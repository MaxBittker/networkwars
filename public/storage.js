// Incremental IndexedDB persistence for the head-to-head tally, with one-time
// migration from legacy localStorage (`nwH2H`) and graceful localStorage fallback.
//
// Why IndexedDB: Safari caps localStorage at ~5 MB UTF-16 (~2.5M chars). Even
// trimmed rounds keep per-decision gaps + think times (~1.6 KB/game), so at
// ~1,500–2,000 games a monolithic localStorage blob hits the quota wall and
// forces multi-megabyte synchronous JSON.stringify + setItem calls on every move
// and review checkpoint. Storing one record per round in IndexedDB writes only
// the changed round (~5–20 KB) asynchronously with hundreds of MB of headroom.

const DB_VERSION = 1;
const ROUNDS_STORE = 'rounds';
const META_STORE = 'meta';
const META_KEY = 'state';

function reqDone(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('IndexedDB request failed'));
  });
}

function txDone(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error || new Error('IndexedDB transaction aborted'));
    tx.onerror = () => reject(tx.error || new Error('IndexedDB transaction failed'));
  });
}

export function createStore({
  key = 'nwH2H',
  dbName = 'nwH2H',
  idb = globalThis.indexedDB,
  ls = globalThis.localStorage,
  loadFallback = () => null,
  saveFallback = () => false,
  onError = () => {},
} = {}) {
  let db = null;
  let mode = 'localStorage';
  let lastCount = 0;
  let writes = 0;
  let fails = 0;
  let lastError = null;

  const dirty = new Set();
  let metaDirty = false;
  let pendingModel = null;
  let flushing = null;

  function openDb() {
    if (!idb) return Promise.reject(new Error('IndexedDB unavailable'));
    return new Promise((resolve, reject) => {
      const req = idb.open(dbName, DB_VERSION);
      req.onupgradeneeded = () => {
        const d = req.result;
        if (!d.objectStoreNames.contains(ROUNDS_STORE)) d.createObjectStore(ROUNDS_STORE);
        if (!d.objectStoreNames.contains(META_STORE)) d.createObjectStore(META_STORE);
      };
      req.onsuccess = () => {
        const d = req.result;
        d.onversionchange = () => { try { d.close(); } catch (_) {} if (db === d) db = null; };
        d.onclose = () => { if (db === d) db = null; };
        resolve(d);
      };
      req.onerror = () => reject(req.error || new Error('IndexedDB open failed'));
      req.onblocked = () => reject(new Error('IndexedDB open blocked'));
    });
  }

  async function ensureDb() {
    if (db) return db;
    db = await openDb();
    return db;
  }

  async function readAll(d) {
    const tx = d.transaction([ROUNDS_STORE, META_STORE], 'readonly');
    const done = txDone(tx);
    const rStore = tx.objectStore(ROUNDS_STORE);
    const mStore = tx.objectStore(META_STORE);
    const [keys, vals, meta] = await Promise.all([
      reqDone(rStore.getAllKeys()),
      reqDone(rStore.getAll()),
      reqDone(mStore.get(META_KEY)),
    ]);
    await done;
    if (!keys.length) return null;
    // Keys are integer round indices; sort numerically in case a mock or browser
    // returns keys out of order, and drop any sparse holes cleanly.
    const pairs = keys.map((k, i) => [Number(k), vals[i]])
      .filter(([k, v]) => Number.isInteger(k) && k >= 0 && v)
      .sort((a, b) => a[0] - b[0]);
    if (!pairs.length) return null;
    const rounds = pairs.map(([, v]) => v);
    const rawIdx = meta && Number.isInteger(meta.idx) ? meta.idx : rounds.length - 1;
    const idx = Math.max(0, Math.min(rounds.length - 1, rawIdx));
    return { rounds, idx };
  }

  async function writeBatch(d, M, keys, prevCount) {
    const tx = d.transaction([ROUNDS_STORE, META_STORE], 'readwrite');
    const rStore = tx.objectStore(ROUNDS_STORE);
    const mStore = tx.objectStore(META_STORE);
    for (const k of keys) {
      if (k >= 0 && k < M.rounds.length) rStore.put(M.rounds[k], k);
    }
    if (M.rounds.length < prevCount) {
      for (let k = M.rounds.length; k < prevCount; k++) rStore.delete(k);
    }
    mStore.put({ idx: M.idx, count: M.rounds.length }, META_KEY);
    await txDone(tx);
  }

  function removeLegacyLS() {
    try { if (ls && ls.getItem(key) != null) ls.removeItem(key); } catch (_) {}
  }

  async function load() {
    try {
      const d = await ensureDb();
      const fromIdb = await readAll(d);
      if (fromIdb) {
        mode = 'idb';
        lastCount = fromIdb.rounds.length;
        // Free the old monolithic localStorage blob now that IDB holds the tally,
        // leaving Safari's 5 MB localStorage quota clear for settings & error logs.
        removeLegacyLS();
        return fromIdb;
      }
      const legacy = loadFallback();
      if (legacy && Array.isArray(legacy.rounds) && legacy.rounds.length) {
        // One-time migration: commit every round to IDB BEFORE deleting the old
        // localStorage copy, so an interrupted migration never loses history.
        const allKeys = legacy.rounds.map((_, i) => i);
        await writeBatch(d, legacy, allKeys, 0);
        mode = 'idb';
        lastCount = legacy.rounds.length;
        writes++;
        removeLegacyLS();
        return legacy;
      }
      mode = 'idb';
      lastCount = 0;
      return null;
    } catch (e) {
      mode = 'localStorage';
      db = null;
      // Only surface an error if IndexedDB exists yet failed; private/headless
      // environments without IDB silently fall back to localStorage.
      if (idb) {
        fails++;
        lastError = String(e && e.message || e);
        onError(e);
      }
      return loadFallback();
    }
  }

  async function runFlush() {
    // Coalesce synchronous back-to-back saves in the same tick into one tx.
    await Promise.resolve();
    while (dirty.size || metaDirty) {
      const M = pendingModel;
      if (!M) { dirty.clear(); metaDirty = false; break; }
      const keys = [...dirty];
      dirty.clear();
      metaDirty = false;
      const prevCount = lastCount;
      let attempt = 0;
      for (;;) {
        try {
          const d = await ensureDb();
          await writeBatch(d, M, keys, prevCount);
          writes++;
          lastCount = M.rounds.length;
          break;
        } catch (e) {
          // iOS Safari can close an idle IDB connection while backgrounded; reopen
          // once and retry before surfacing a save failure.
          if (attempt === 0) {
            attempt++;
            try { if (db) db.close(); } catch (_) {}
            db = null;
            continue;
          }
          fails++;
          lastError = String(e && e.message || e);
          onError(e);
          break;
        }
      }
    }
  }

  function save(M, indices) {
    if (mode !== 'idb') return saveFallback();
    pendingModel = M;
    metaDirty = true;
    if (indices == null) {
      if (M && Number.isInteger(M.idx) && M.idx >= 0 && M.idx < M.rounds.length) dirty.add(M.idx);
    } else if (typeof indices === 'number') {
      if (indices >= 0 && indices < M.rounds.length) dirty.add(indices);
    } else {
      for (const k of indices) if (k >= 0 && k < M.rounds.length) dirty.add(k);
    }
    if (M && M.rounds.length > lastCount) {
      for (let k = lastCount; k < M.rounds.length; k++) dirty.add(k);
    }
    if (!flushing) {
      flushing = runFlush().finally(() => { flushing = null; });
    }
    return true;
  }

  async function flush() {
    while (flushing) await flushing;
  }

  async function clear() {
    dirty.clear();
    metaDirty = false;
    pendingModel = null;
    await flush();
    try { if (ls) ls.removeItem(key); } catch (_) {}
    if (idb) {
      try {
        const d = await ensureDb();
        const tx = d.transaction([ROUNDS_STORE, META_STORE], 'readwrite');
        tx.objectStore(ROUNDS_STORE).clear();
        tx.objectStore(META_STORE).clear();
        await txDone(tx);
        lastCount = 0;
      } catch (_) {}
    }
  }

  function info() {
    return { mode, writes, fails, lastError };
  }

  return { load, save, flush, clear, info };
}
