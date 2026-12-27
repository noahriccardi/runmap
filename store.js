// Saved data, kept in this browser (IndexedDB). Nothing here is ever uploaded.

const STORES = { activities: "id", ways: "id", tiles: "key", areas: "id", kv: "key" };

export async function openStore(name = "runmap") {
  const db = await new Promise((done, fail) => {
    const request = indexedDB.open(name, 1);
    request.onupgradeneeded = () => {
      for (const [store, keyPath] of Object.entries(STORES)) request.result.createObjectStore(store, { keyPath });
    };
    request.onsuccess = () => done(request.result);
    request.onerror = () => fail(request.error);
  });
  const run = (store, mode, work) => new Promise((done, fail) => {
    const tx = db.transaction(store, mode);
    const request = work(tx.objectStore(store));
    tx.oncomplete = () => done(request?.result);
    tx.onabort = () => fail(tx.error?.name === "QuotaExceededError"
      ? new Error("This browser is out of storage space for RunMap.") : tx.error);
  });
  return {
    all: store => run(store, "readonly", s => s.getAll()),
    put: (store, values) => run(store, "readwrite", s => { for (const v of values) s.put(v); }),
    remove: (store, keys) => run(store, "readwrite", s => { for (const k of keys) s.delete(k); }),
    clear: store => run(store, "readwrite", s => { s.clear(); }),
  };
}

/** The same interface held in memory, for tests. */
export function memoryStore() {
  const data = Object.fromEntries(Object.keys(STORES).map(name => [name, new Map()]));
  return {
    all: async store => [...data[store].values()].map(v => structuredClone(v)),
    put: async (store, values) => { for (const v of values) data[store].set(v[STORES[store]], structuredClone(v)); },
    remove: async (store, keys) => { for (const k of keys) data[store].delete(k); },
    clear: async store => { data[store].clear(); },
  };
}
