// Unit gate for public/storage.js: verifies localStorage -> IndexedDB migration,
// incremental per-round saves, write coalescing, iOS idle-close recovery, reset,
// and localStorage fallback without losing history.
import assert from 'node:assert/strict';
import { createStore } from '../public/storage.js';

function makeFakeLS() {
  const m = new Map();
  return {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(k, String(v)); },
    removeItem: (k) => { m.delete(k); },
    _map: m,
  };
}

function makeFakeIDB({ failOpen = false, failFirstWrite = false, failMigration = false } = {}) {
  const stores = new Map();
  let writes = 0, puts = 0, opens = 0;
  let closed = false;

  const asyncReq = (fn) => {
    const req = {};
    queueMicrotask(() => {
      try {
        req.result = fn();
        req.onsuccess?.();
      } catch (err) {
        req.error = err;
        req.onerror?.();
      }
    });
    return req;
  };

  const api = {
    open() {
      const req = {};
      queueMicrotask(() => {
        if (failOpen) { req.error = new Error('IDB blocked'); req.onerror?.(); return; }
        opens++;
        closed = false;
        const db = {
          objectStoreNames: { contains: (n) => stores.has(n) },
          createObjectStore: (n) => { stores.set(n, new Map()); },
          close: () => { closed = true; db.onclose?.(); },
          transaction(names, mode) {
            if (closed) throw new Error('InvalidStateError: connection closed');
            const tx = {};
            const ops = [];
            let failed = false;
            const scheduleFinish = () => {
              if (tx._scheduled) return;
              tx._scheduled = true;
              setImmediate(() => {
                if (failed) return;
                if (mode === 'readwrite') {
                  writes++;
                  if (failMigration && writes === 1) {
                    tx.error = new Error('migration quota'); tx.onerror?.(); return;
                  }
                  if (failFirstWrite && writes === 1) {
                    closed = true;
                    tx.error = new Error('InvalidStateError'); tx.onerror?.(); return;
                  }
                }
                for (const op of ops) op();
                tx.oncomplete?.();
              });
            };
            tx.objectStore = (name) => {
              const map = stores.get(name);
              return {
                getAllKeys: () => { scheduleFinish(); return asyncReq(() => [...map.keys()]); },
                getAll: () => { scheduleFinish(); return asyncReq(() => [...map.values()].map(v => structuredClone(v))); },
                get: (k) => { scheduleFinish(); return asyncReq(() => structuredClone(map.get(k))); },
                put: (v, k) => {
                  scheduleFinish();
                  puts++;
                  ops.push(() => map.set(k, structuredClone(v)));
                },
                delete: (k) => {
                  scheduleFinish();
                  ops.push(() => map.delete(k));
                },
                clear: () => {
                  scheduleFinish();
                  ops.push(() => map.clear());
                },
              };
            };
            return tx;
          },
        };
        req.result = db;
        if (!stores.size) req.onupgradeneeded?.();
        req.onsuccess?.();
      });
      return req;
    },
    stats: () => ({ writes, puts, opens, stores }),
    simulateClose: () => { closed = true; },
  };
  return api;
}

const sampleRound = (seed, res = 'won') => ({
  seed, rules: 2, at: 1000 + seed, startNodes: null,
  you: { result: res, turns: 10, red: 24, moves: [], hist: [], review: null },
  ai: { result: 'won', turns: 9, red: 24, moves: [], hist: [], review: null },
});

// 1. Legacy localStorage -> IndexedDB migration preserves every round and frees LS.
{
  const ls = makeFakeLS(), idb = makeFakeIDB();
  const legacy = { rounds: Array.from({ length: 50 }, (_, i) => sampleRound(i + 1)), idx: 49 };
  ls.setItem('nwH2H', JSON.stringify(legacy));
  const store = createStore({
    idb, ls,
    loadFallback: () => JSON.parse(ls.getItem('nwH2H') || 'null'),
  });
  const loaded = await store.load();
  assert.equal(loaded.rounds.length, 50);
  assert.equal(loaded.idx, 49);
  assert.equal(store.info().mode, 'idb');
  assert.equal(ls.getItem('nwH2H'), null, 'legacy LS copy cleared only after IDB commit');

  // Reopen reads directly from IDB in order.
  const store2 = createStore({ idb, ls });
  const reloaded = await store2.load();
  assert.deepEqual(reloaded, legacy);
}

// 2. Failed migration leaves localStorage untouched and falls back cleanly.
{
  const ls = makeFakeLS(), idb = makeFakeIDB({ failMigration: true });
  const legacy = { rounds: [sampleRound(1), sampleRound(2)], idx: 1 };
  ls.setItem('nwH2H', JSON.stringify(legacy));
  let errs = 0;
  const store = createStore({
    idb, ls,
    loadFallback: () => JSON.parse(ls.getItem('nwH2H') || 'null'),
    onError: () => errs++,
  });
  const loaded = await store.load();
  assert.deepEqual(loaded, legacy);
  assert.equal(store.info().mode, 'localStorage');
  assert.notEqual(ls.getItem('nwH2H'), null, 'legacy LS must survive failed migration');
  assert.equal(errs, 1);
}

// 3. Incremental saves only write dirty rounds, coalesce concurrent saves, and
//    automatically include newly appended rounds.
{
  const ls = makeFakeLS(), idb = makeFakeIDB();
  const store = createStore({ idb, ls });
  assert.equal(await store.load(), null);
  const M = { rounds: Array.from({ length: 20 }, (_, i) => sampleRound(i + 1)), idx: 19 };
  store.save(M, 0);
  await store.flush();
  const putsAfterInit = idb.stats().puts;
  assert.equal(putsAfterInit, 21, 'initial save writes all 20 new rounds + meta');

  // Mutate only round 19 and call save twice synchronously -> coalesced into 1 tx!
  M.rounds[19].you.turns = 15;
  store.save(M, 19);
  M.rounds[19].you.turns = 16;
  store.save(M, 19);
  await store.flush();
  assert.equal(idb.stats().puts - putsAfterInit, 2, 'only 1 dirty round + meta written');
  assert.equal(idb.stats().writes, 2, 'concurrent saves coalesced into one transaction');

  // Reopen verifies latest value persisted.
  const store2 = createStore({ idb, ls });
  const reloaded = await store2.load();
  assert.equal(reloaded.rounds[19].you.turns, 16);
}

// 4. iOS Safari idle DB close recovers transparently by reopening once.
{
  const ls = makeFakeLS(), idb = makeFakeIDB({ failFirstWrite: true });
  let errs = 0;
  const store = createStore({ idb, ls, onError: () => errs++ });
  await store.load();
  const M = { rounds: [sampleRound(7)], idx: 0 };
  store.save(M, 0);
  await store.flush();
  assert.equal(errs, 0, 'transient closed connection retried without surfacing error');
  assert.equal(idb.stats().opens, 2, 'reopened once after closed connection');
  const reloaded = await createStore({ idb, ls }).load();
  assert.equal(reloaded.rounds[0].seed, 7);
}

// 5. Fallback when IndexedDB is unavailable or blocked.
{
  const ls = makeFakeLS(), idb = makeFakeIDB({ failOpen: true });
  let fallbackSaves = 0;
  const store = createStore({
    idb, ls,
    loadFallback: () => ({ rounds: [sampleRound(9)], idx: 0 }),
    saveFallback: () => { fallbackSaves++; return true; },
  });
  const loaded = await store.load();
  assert.equal(loaded.rounds[0].seed, 9);
  assert.equal(store.info().mode, 'localStorage');
  store.save(loaded, 0);
  assert.equal(fallbackSaves, 1);
}

// 6. clear() removes both IDB and localStorage state.
{
  const ls = makeFakeLS(), idb = makeFakeIDB();
  ls.setItem('nwH2H', 'stale');
  const store = createStore({ idb, ls });
  await store.load();
  store.save({ rounds: [sampleRound(1)], idx: 0 }, 0);
  await store.flush();
  await store.clear();
  assert.equal(ls.getItem('nwH2H'), null);
  assert.equal(await createStore({ idb, ls }).load(), null);
}

console.log('PASS: storage migration, failed-migration safety, incremental coalesced saves, iOS reopen recovery, fallback, clear');
