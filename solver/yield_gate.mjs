// Gate for engine.worker.js's between-chunk yield and its liveness reporting.
// On iOS, WebKit brokers every MessagePort through its networking process; when
// iOS suspends or kills that process, ports stop delivering with no error. The
// worker's search used to yield through a MessageChannel and then hung forever,
// wedging the AI and review workers for the rest of the session (found via the
// page's stall reports on a phone). The worker now yields on timers only; this
// makes MessageChannel unusable before loading it, so any reintroduction fails.
// It also checks what the page's stall reports rely on: a `beat` per finished
// search chunk, and a `ping` answered outside the request queue mid-search.
//
//   node solver/yield_gate.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

globalThis.MessageChannel = class {
  constructor() { throw new Error('engine.worker.js must not use MessageChannel (iOS drops ports)'); }
};
globalThis.self = globalThis;
const pending = new Map(), beats = [], pongs = [];
let nextReq = 0;
self.postMessage = (msg) => {
  if (msg.type === 'beat') { beats.push(msg.sims); return; }
  if (msg.type === 'pong') { pongs.push(msg.probe); return; }
  const r = pending.get(msg.id);
  if (r) { pending.delete(msg.id); r(msg.result); }
};
await import('../public/engine.worker.js');
function api(path, method = 'GET', body = null) {
  const id = String(++nextReq);
  return new Promise((res) => { pending.set(id, res); self.onmessage({ data: { id, path, method, body } }); });
}
const within = (p, ms, what) => Promise.race([p, new Promise((_, rej) =>
  setTimeout(() => rej(new Error(`${what}: no reply after ${ms} ms`)), ms).unref())]);

const game = await api('/api/game', 'POST', { seed: 11 });
const search = { sims: 6000, maxSims: 30000 };
const first = within(api(`/api/game/${game.id}/search`, 'POST', search), 60000, 'search');
setTimeout(() => self.onmessage({ data: { ping: 1 } }), 0);   // lands between chunks
const out = await first;
assert.equal(out.done, true, 'the search runs to its own stop');
assert.ok(beats.length >= 2, 'one beat per finished chunk');
assert.equal(beats.at(-1), out.sims, 'the last beat is the final sim count');
assert.equal(pongs.length, 1, 'a ping is answered mid-search, outside the queue');
const p = pongs[0];
assert.equal(p.path, `/api/game/${game.id}/search`);
assert.equal(p.pumping, true);
assert.ok(p.chunks >= 1 && p.lastChunkMs >= 0 && p.busyMs >= 0, JSON.stringify(p));
const again = await within(api(`/api/game/${game.id}/search`, 'POST', search), 60000, 'repeat search');
assert.deepEqual(again.all, out.all, 'timer-yield searches are deterministic');
self.onmessage({ data: { ping: 1 } });
assert.equal(pongs[1].path, null, 'an idle worker reports no request in progress');

// ---- page stall accounting + dead-worker recovery (from public/index.html) ----
const page = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
let fakeNow = 1000, visState = 'visible', visHandler = null, intervalFn = null;
const reported = [], spawned = [];
class FakeWorker {
  constructor(url) {
    this.url = url;
    this.terminated = false;
    this.answerPing = false;
    this.answerReq = false;
    spawned.push(this);
  }
  postMessage(msg) {
    if (this.terminated) return;
    if (msg.ping && this.answerPing) this.onmessage?.({ data: { type: 'pong', probe: { ok: 1 } } });
    if (msg.id && this.answerReq) this.onmessage?.({ data: { id: msg.id, result: { ok: true } } });
  }
  terminate() { this.terminated = true; }
}
const ctx = vm.createContext({
  Worker: FakeWorker,
  Map, Promise, Math, JSON,
  performance: { now: () => fakeNow },
  document: {
    get visibilityState() { return visState; },
    addEventListener: (ev, fn) => { if (ev === 'visibilitychange') visHandler = fn; },
  },
  setInterval: (fn) => { intervalFn = fn; return 1; },
  setTimeout: (fn) => { queueMicrotask(fn); return 1; },
  clearTimeout: () => {},
  reportError: (src, msg) => reported.push({ src, msg }),
});
const start = page.indexOf('const engines = [];');
const end = page.indexOf("const api = makeEngine('you');");
vm.runInContext(page.slice(start, end), ctx);

const call = ctx.makeEngine('ai');
assert.equal(spawned.length, 1);
const req1 = call('/api/game/1/search', 'POST', {});
// Advance 60s visible, hide for 200s, then 55s visible: total=315s, visible=115s (<120s).
fakeNow += 60000;
visState = 'hidden'; visHandler();
fakeNow += 200000;
visState = 'visible'; visHandler();
fakeNow += 55000;
intervalFn();
await new Promise(r => setTimeout(r, 10));
assert.equal(reported.length, 0, 'must not flag stall before 120s of actual visible time');
assert.equal(spawned[0].terminated, false);
// 6 more visible seconds -> 121s visible (<= 321s total): worker fails ping and is respawned.
fakeNow += 6000;
intervalFn();
const reply1 = await req1;
assert.match(reply1.error, /restarted/, 'hung request resolves with restart error');
assert.equal(spawned.length, 2, 'dead worker is replaced with a fresh worker');
assert.equal(spawned[0].terminated, true, 'dead worker is terminated');
assert.notEqual(spawned[0].url, spawned[1].url, 'respawned worker gets a distinct URL');
assert.equal(reported.length, 1);
assert.match(reported[0].msg, /after 121s visible \(321\.0s total\).*restarting worker/);
// Fresh worker serves subsequent requests normally.
spawned[1].answerReq = true;
const reply2 = await call('/api/game', 'POST', { seed: 1 });
assert.deepEqual(reply2, { ok: true });
// A slow worker that DOES answer ping must NOT be terminated.
spawned[1].answerReq = false;
spawned[1].answerPing = true;
const req3 = call('/api/game/2/search', 'POST', {});
fakeNow += 125000;
intervalFn();
await new Promise(r => setTimeout(r, 10));
assert.equal(spawned.length, 2, 'live worker answering ping is not restarted');
assert.equal(spawned[1].terminated, false);
assert.equal(reported.length, 2);
assert.match(reported[1].msg, /worker answers: \{"ok":1\}/);
spawned[1].onmessage({ data: { id: 3, result: { finished: true } } });
assert.deepEqual(await req3, { finished: true });

console.log(`PASS: no MessageChannel in the worker; ${beats.length} beats, mid-search ping `
  + `answered (${p.chunks} chunks in), repeat search identical (${out.sims} sims); `
  + `visible stall clock & dead-worker recovery verified`);
process.exit(0);
