// In-browser game server — the SAME C engine the solver uses, compiled to WASM and
// run in a Web Worker so the 6000-sim C-UCT search never blocks the UI. Direct port
// of solver/server.py: it holds game state and sequences C-engine calls, building
// the exact same view/log/events/search JSON the page already speaks. No game
// logic lives here — board-gen, the four bots, the fair-coin-attrition battle, reinforcement
// and the search are all in fast_engine.c (via fastnw.js). The frontend is now fully
// self-contained: no HTTP API, no Python.
import { loadEngine, FACTIONS, FIDX, MAXN, RULES_VERSION } from './fastnw.js';

let E = null;                 // the WASM engine (loaded once)
const GAMES = {};
let nextId = 0;
const newId = () => String(++nextId);

// Make the C engine's global topology match game g before any mutation (server._select).
function select(g) { E.setTopologyCsr(g.owner.length, g.adj); }

function updateWinner(g) {
  const c = E.counts(g.owner);
  const w = E.checkWinner(g.owner);
  if (w >= 0) { g.over = true; g.winner = FACTIONS[w]; g.youWon = (w === 0); return; }
  // RED wiped out: attacks can only launch FROM an owned node, so at 0 nodes red can
  // never move again and the game is already lost — no bot needs to reach 24 to prove
  // it. Call it now, instead of leaving the player with no legal moves, forced to End
  // Turn while the bots race to the win. (`winner` stays null: which bot eventually
  // takes it is undecided, and no UI reads it.)
  if (c[0] === 0) { g.over = true; g.youWon = false; }
}

function view(g) {
  const n = g.owner.length;
  const nodes = [];
  for (let i = 0; i < n; i++) {
    nodes.push({ id: i, x: g.x[i], y: g.y[i],
      owner: FACTIONS[g.owner[i]], strength: g.strength[i] });
  }
  const c = E.counts(g.owner);
  const counts = {};
  for (let f = 0; f < 5; f++) counts[FACTIONS[f]] = c[f];
  const legal = g.over ? [] : E.legalMoves(g.owner, g.strength, g.adj).map(([a, b]) => ({ from: a, to: b }));
  return { id: g.id, seed: g.seed, nodes, links: g.links, counts, turn: g.turn, legalMoves: legal,
    over: g.over, youWon: g.youWon, winner: g.winner, rules: g.rules };
}

function newGame(seed, persist = true, rules = RULES_VERSION) {
  if (seed == null) seed = (Math.floor(Math.random() * 0x7fffffff) + 1);
  const d = E.newGame(seed, rules);
  const g = { id: newId(), owner: d.owner, strength: d.strength, x: d.x, y: d.y,
    adj: d.adj, links: d.links, mb: d.mb, turn: 1, over: false, youWon: false,
    winner: null, seed, rules };
  if (persist) GAMES[g.id] = g;
  return g;
}

// Start a game from an externally-parsed board (list of {id,x,y,owner,strength}).
// Adjacency = 8-connectivity over (x,y), matching the iOS-parse path in server.py.
function gameFromBoard(boardNodes, mbSeed) {
  if (!Array.isArray(boardNodes) || !boardNodes.length || boardNodes.length > MAXN)
    throw new Error('invalid board size');
  const n = boardNodes.length;
  const owner = new Int32Array(n), strength = new Int32Array(n);
  const x = new Int32Array(n), y = new Int32Array(n);
  const ids = new Set(), cells = new Set();
  for (const nd of boardNodes) {
    if (!nd || !Number.isInteger(nd.id) || nd.id < 0 || nd.id >= n || ids.has(nd.id) ||
        !Number.isInteger(nd.x) || !Number.isInteger(nd.y) ||
        nd.x < -2147483648 || nd.x > 2147483647 || nd.y < -2147483648 || nd.y > 2147483647 ||
        !Object.hasOwn(FIDX, nd.owner) || !Number.isInteger(nd.strength) ||
        nd.strength < 0 || nd.strength > 2147483647 || cells.has(`${nd.x},${nd.y}`))
      throw new Error('invalid board node');
    ids.add(nd.id); cells.add(`${nd.x},${nd.y}`);
    owner[nd.id] = FIDX[nd.owner];
    strength[nd.id] = nd.strength;
    x[nd.id] = nd.x; y[nd.id] = nd.y;
  }
  const adj = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++)
    for (let j = i + 1; j < n; j++)
      if (Math.abs(x[i] - x[j]) <= 1 && Math.abs(y[i] - y[j]) <= 1) { adj[i].push(j); adj[j].push(i); }
  E.setTopologyCsr(n, adj);
  const links = E.getLinks();
  const g = { id: newId(), owner, strength, x, y, adj, links,
    mb: (mbSeed != null ? mbSeed : (Math.floor(Math.random() * 0x7fffffff) + 1)),
    turn: 1, over: false, youWon: false, winner: null, seed: null, rules: RULES_VERSION };
  updateWinner(g);
  GAMES[g.id] = g;
  return g;
}

function doAttack(g, frm, to) {
  if (g.over) return { error: 'game is over', _status: 409 };
  select(g);
  if (g.owner[frm] !== 0 || !E.isLegalAttack(g.owner, g.strength, frm, to))
    return { error: 'illegal attack', _status: 400 };
  E.useMb32(g.mb);
  const { flips, meta } = E.attackLogged(g.owner, g.strength, frm, to);
  g.mb = E.getMb32();
  updateWinner(g);
  const log = [{ type: 'attack', attacker: 'red', from: frm, to,
    captured: meta.captured, fromStart: meta.fromStart, toStart: meta.toStart, flips,
    fromStrength: meta.fromStrength, toStrength: meta.toStrength }];
  const out = view(g); out.log = log;
  return out;
}

// RED reinforce + the four bot turns, replayed move-by-move so the browser can
// animate each step. Drives the SAME C primitives in the SAME order as the engine's
// atomic end_turn (reinforce is RNG-free; only battles advance the mb32 dice), so the
// final board + g.mb are bit-identical to end_turn — just observable. Port of
// server.do_end_turn.
function doEndTurn(g) {
  if (g.over) return { error: 'game is over', _status: 409 };
  select(g);
  E.useMb32(g.mb);
  const owner = g.owner, strength = g.strength;
  const events = [];

  const reinforceStep = (fidx) => {
    const before = strength.slice();
    E.reinforce(owner, strength, fidx);
    const ch = [];
    for (let i = 0; i < strength.length; i++)
      if (strength[i] !== before[i]) ch.push({ id: i, to: strength[i] });
    if (ch.length) events.push({ type: 'reinforce', faction: FACTIONS[fidx], changes: ch });
  };

  reinforceStep(0);                                    // RED reinforce
  if (E.checkWinner(owner) < 0) {
    for (let b = 1; b < 5; b++) {                       // green, yellow, blue, purple
      if (E.counts(owner)[b] === 0) continue;           // eliminated faction takes no turn
      let won = false;
      const st = E.botTurnBegin(owner, strength, b);     // strongest-first island pass,
      for (;;) {                                         // chains follow each capture
        const mv = E.botTurnNext(owner, strength, b, st);
        if (mv === null) break;
        const [frm, to] = mv;
        const attacker = FACTIONS[owner[frm]];
        const fs = strength[frm], ts = strength[to];
        const { flips, meta } = E.attackLogged(owner, strength, frm, to);
        events.push({ type: 'attack', attacker, from: frm, to, fromStart: fs, toStart: ts,
          flips, captured: meta.captured, fromStrength: meta.fromStrength,
          toStrength: meta.toStrength });
        if (E.checkWinner(owner) >= 0) { won = true; break; }
      }
      E.botTurnEnd(st);
      if (won) break;
      reinforceStep(b);                                 // bot reinforces
    }
  }

  g.mb = E.getMb32();
  g.turn += 1;
  updateWinner(g);
  const out = view(g);
  out.events = events;
  return out;
}

// The SAME C-UCT MCTS the sim/phone driver uses, for RED's current turn. Rolls out on
// the private sim stream (never g.mb, the real game dice), so calling this can't leak
// future dice into play. Port of server.do_search.
// Shape a root-children readout (acts/visits/q from the engine) into the ranked
// {winexp, visits, top, best} the UI speaks — used for both progress + final.
function buildResult(acts, visits, q) {
  if (acts.length === 0) return { winexp: null, visits: 0, top: [], best: null };
  const order = [...acts.keys()].sort((a, b) => visits[b] - visits[a]);
  let tv = 0; for (const v of visits) tv += v;
  const top = [];
  for (const k of order) {
    const a = acts[k];
    const [frm, to] = a === -1 ? [null, null] : [a >> 8, a & 0xFF];
    top.push({ action: a, from: frm, to, visits: visits[k],
      frac: tv ? visits[k] / tv : 0, q: q[k] });
  }
  // `all` is the full ranked list (not just top-8): the blunder alert needs the Q
  // of whatever move the player actually chose, which is often a low-visit tail move.
  return { winexp: top[0].q, visits: tv, top: top.slice(0, 8), all: top, best: top[0] };
}

// Adaptive budget: floor `sims`, ceiling `maxSims`. The search runs past the
// floor only while the top two root moves stay close AND RED is not already
// comfortably ahead (deepthink gating, HARD_SET.md: strength saturates at 32k),
// and stops once the leader dominates or is uncatchable.
// maxSims 32k ≈ ~0.2-1s in the worker on genuinely contested positions (~18 MiB heap).
//
// Driven in CHUNK-sized steps over a persistent tree (bit-identical to the
// one-shot uctSearch) so we can post intermediate root stats: with `tag` set, a
// {type:'progress', tag, result} message is sent after every chunk, letting the
// page watch the suggestions + win% converge live. The final result is returned
// normally; it's the threshold-gated answer autoplay commits its move on.
//
// The loop yields to the event loop between chunks and ABORTS (returning the
// tree's current best) the moment another request lands in `inbox` — an
// attack or end-turn must never wait out a multi-second search. Autoplay is
// unaffected: it awaits each search with nothing else queued, so its searches
// always run to their converged stop.
// `grade` requests grading mode: accurate comparison ACROSS the root moves (root
// min-visit floor + no dominance early-stops + burn-in-free Qs) instead of the
// fastest best-move pick. Used by the flows that GRADE human play (blunder alert,
// score-my-decisions) — never by autoplay or the h2h AI, which are trying to win.
// The engine flag is sticky, so it's cleared on every exit (abort included).
const SEARCH_CHUNK = 2000;
const SEARCH_STEP = 256;
const SEARCH_SLICE_MS = 100;
async function doSearch(g, sims = 2000, cPuct = 2.5, nroll = 1, simSeed = 0x12345678,
                        maxSims = 32000, tag = null, grade = false) {
  select(g);
  E.useSim(simSeed);
  E.setGrade(grade ? 1 : 0);
  try {
    E.uctBegin(g.owner, g.strength, g.turn, sims, cPuct, nroll, maxSims);
    let done = false;
    while (!done) {
      // Step in small increments and yield once we finish SEARCH_CHUNK sims OR
      // spend SEARCH_SLICE_MS ms, so slow/mobile positions still answer pings
      // and incoming aborts promptly without adding timer overhead on fast ones.
      const sliceAt = performance.now();
      let stepped = 0;
      while (!done && stepped < SEARCH_CHUNK) {
        const step = Math.min(SEARCH_STEP, SEARCH_CHUNK - stepped);
        done = E.uctStep(step);
        stepped += step;
        if (!done && performance.now() - sliceAt >= SEARCH_SLICE_MS) break;
      }
      live.chunks++; live.chunkAt = performance.now();
      self.postMessage({ type: 'beat', sims: E.uctSimsDone() });   // progress, for stall reports
      if (tag != null) {
        const r = E.uctReport();
        const out = buildResult(r.acts, r.visits, r.q);
        out.sims = E.uctSimsDone(); out.done = done;
        self.postMessage({ type: 'progress', tag, result: out });
      }
      if (!done) {
        await yieldToInbox();                 // let queued client messages land
        if (inbox.length) break;              // someone is waiting — answer with what we have
      }
    }
    const r = E.uctReport();
    const out = buildResult(r.acts, r.visits, r.q);
    out.sims = E.uctSimsDone(); out.done = done;
    return out;
  } finally {
    E.setGrade(0);
  }
}

// ---- sweep-up: is this game actually over, and what does the mop-up play next?
// Both pages ask here after every position change instead of reading win% off a
// search. The certificate plays the mop-up policy itself to the end `trials` times
// on fresh dice and passes only if at most `maxLosses` of them lose, so the answer
// is about the policy the button runs rather than about how the SEARCH would play
// (see fast_engine.c: the old "every root move wins >99.95%" gate authorized
// mop-ups that lost 5.3% of the time). Cheap enough to run every move: a trial
// costs about one rollout, so 1000 of them ~ a 1000-sim search.
function doSweepCheck(g, trials, maxLosses) {
  select(g);
  if (g.over) return { ok: false, over: true, losses: 0, trials, maxLosses };
  const losses = E.sweepCertify(g.owner, g.strength, g.turn, trials, maxLosses);
  return { ok: losses <= maxLosses, losses, trials, maxLosses,
    move: E.sweepMove(g.owner, g.strength) };   // null = no attack left, end turn
}

// ---- message dispatch: mirrors server.py's HTTP routes ----
function route(path, method, body) {
  const q = path.indexOf('?');
  if (q >= 0) path = path.slice(0, q);
  body = body || {};

  // One pass supplies every historical position. No battle logs, per-move
  // messages, or retained game in GAMES; the caller caches this one trajectory.
  if (path === '/api/replay' && method === 'POST') {
    const g = newGame(body.seed, false, body.rules);
    const frames = [view(g)];
    E.useMb32(g.mb);
    for (const mv of body.moves) {
      if (g.over) throw new Error('replay continues after game over');
      E.replayMove(g.owner, g.strength, mv);
      if (mv.e) g.turn++;
      updateWinner(g);
      frames.push(view(g));
    }
    return { frames };
  }

  if (path === '/api/game' && method === 'POST') return view(newGame(body.seed, true, body.rules));

  if (path.startsWith('/api/game/')) {
    const rest = path.slice('/api/game/'.length);
    const slash = rest.indexOf('/');
    const gid = slash < 0 ? rest : rest.slice(0, slash);
    const action = slash < 0 ? '' : rest.slice(slash + 1);
    const g = GAMES[gid];
    if (!g) return { error: 'no such game', _status: 404 };
    if (method === 'DELETE' && action === '') { delete GAMES[gid]; return { ok: true }; }
    if (method === 'GET' && action === '') return view(g);
    if (action === 'attack') return doAttack(g, body.from, body.to);
    if (action === 'end-turn') return doEndTurn(g);
    if (action === 'search') return doSearch(g,
      body.sims != null ? body.sims | 0 : 2000, 2.5, 1, 0x12345678,
      body.maxSims != null ? body.maxSims | 0 : 32000,
      body.tag != null ? body.tag : null,
      !!body.grade);
    if (action === 'sweep-check') return doSweepCheck(g,
      body.trials != null ? body.trials | 0 : 1000,
      body.maxLosses != null ? body.maxLosses | 0 : 0);
  }

  // Loading a saved board from the iOS workflow: the caller fetches the file text
  // (server-only) and hands us its nodes here so the WASM engine builds the game.
  // (No shipped page drives this since the free-play page was removed 2026-08-14;
  // kept for the /grab-/load tooling path.)
  if (path === '/load-board' && method === 'POST') return view(gameFromBoard(body.nodes, body.mb));

  return { error: 'not found', _status: 404 };
}

// ---- message pump: requests queue in `inbox` and are served strictly in order.
// The point of the explicit queue (vs handling each message inline) is that the
// search can SEE waiting requests and abort between chunks, so game actions get
// sub-chunk (~50ms) latency instead of queueing behind a multi-second search.
const inbox = [];
let pumping = false;

// Liveness, for the page's stall reports: the request being served and since when,
// and how far the current search has got. Read by probe(), which answers a ping
// outside the request queue, so a stalled request still shows where it stopped.
const live = { path: null, since: 0, chunks: 0, chunkAt: 0, yieldSince: 0 };
function probe() {
  const now = performance.now(), ago = (t) => t ? Math.round(now - t) : null;
  return { pumping, queued: inbox.length, path: live.path, busyMs: ago(live.since),
    chunks: live.chunks, lastChunkMs: ago(live.chunkAt), yieldWaitMs: ago(live.yieldSince),
    engine: !!E };
}

// Macrotask yield between search chunks: client postMessages that arrived during
// the last chunk land in `inbox` before it resolves. A timer, not a MessageChannel:
// WebKit brokers every MessagePort through its networking process, which iOS
// suspends or kills when the app is backgrounded, and ports then stop delivering
// with no error. A search awaiting one hung its worker for the rest of the session
// (2026-09-28: the phone's AI and review workers all stalled on /search). Timer
// yields measured no slower (20k-sim searches, WebKit and Chromium: ~600 ms either
// way), and yield_gate.mjs keeps MessageChannel out of this worker.
const yieldToInbox = () => new Promise(resolve => {
  live.yieldSince = performance.now();
  setTimeout(() => { live.yieldSince = 0; resolve(); }, 0);
});

self.onmessage = (ev) => {
  if (ev.data && ev.data.ping) { self.postMessage({ type: 'pong', probe: probe() }); return; }
  inbox.push(ev.data); pump();
};

async function pump() {
  if (pumping) return;
  pumping = true;
  while (inbox.length) {
    const { id, path, method, body } = inbox.shift();
    Object.assign(live, { path, since: performance.now(), chunks: 0, chunkAt: 0 });
    try {
      if (!E) {
        E = await loadEngine();
        // Settle on a clear winner: stop once the leading move's win-prob is decisive
        // (<=3% / >=97%) or beats the runner-up by >=15pts (>=256 visits), OR once
        // it leads by >=2.5x visits / RED is already >=85% ahead (>=1024 visits).
        // Contested comeback positions still search up to the 32k ceiling
        // (HARD_SET.md: strength saturates at 32k; 288/300 = 96.0% at ~140k sims/game,
        // ~9-10x faster than the un-gated 150k ceiling). Ignored in grading mode.
        E.setValueStop(0.03, 0.97, 0.15, 256);
        E.setDeepthink(2.5, 1024, 0.85);
      }
      const result = await route(path, method || 'GET', body);
      self.postMessage({ id, result });
    } catch (err) {
      self.postMessage({ id, result: { error: String(err && err.message || err) } });
    }
  }
  live.path = null; live.since = 0;
  pumping = false;
}
