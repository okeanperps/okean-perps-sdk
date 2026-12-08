/**
 * Key-value stores for what quantum accounts keep on the user's device: public trees and signed
 * messages still waiting to land. Any object with get, set and delete works; these two are kept in
 * memory or in the browser's IndexedDB.
 */

/** A store of values by key. */
export interface QuantumStore<T> {
  get(key: string): Promise<T | undefined>;
  set(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

/**
 * A store that writes insert-if-absent: add() fails with a StoreKeyExistsError when the key is
 * already there, so a second writer cannot replace the first one's value.
 */
export interface QuantumAddStore<T> {
  get(key: string): Promise<T | undefined>;
  add(key: string, value: T): Promise<void>;
  delete(key: string): Promise<void>;
}

/** Thrown by add() when the key already holds a value. */
export class StoreKeyExistsError extends Error {
  override readonly name = "StoreKeyExistsError";
  constructor(readonly key: string) {
    super(`The store already holds ${key}.`);
  }
}

/** A store in memory, for one session or for scripts. Values are copied in and out. */
export function memoryStore<T>(): QuantumStore<T> & QuantumAddStore<T> {
  const entries = new Map<string, T>();
  return {
    add: (key, value) => {
      if (entries.has(key)) return Promise.reject(new StoreKeyExistsError(key));
      entries.set(key, structuredClone(value));
      return Promise.resolve();
    },
    get: (key) => {
      const value = entries.get(key);
      return Promise.resolve(value === undefined ? undefined : structuredClone(value));
    },
    set: (key, value) => {
      entries.set(key, structuredClone(value));
      return Promise.resolve();
    },
    delete: (key) => {
      entries.delete(key);
      return Promise.resolve();
    },
  };
}

const STORE = "entries";

/**
 * A store in IndexedDB database `name`, kept across visits. `accept` checks what is read back;
 * anything else reads as missing. `factory` defaults to the page's indexedDB.
 */
export function indexedDbStore<T>(
  name: string,
  accept: (value: unknown) => value is T,
  factory?: IDBFactory,
): QuantumStore<T> & QuantumAddStore<T> {
  let opened: Promise<IDBDatabase> | undefined;

  function database(): Promise<IDBDatabase> {
    opened ??= new Promise<IDBDatabase>((resolve, reject) => {
      const idb = factory ?? (globalThis.indexedDB as IDBFactory | undefined);
      if (!idb) {
        reject(new Error("IndexedDB is not available here."));
        return;
      }
      const request = idb.open(name, 1);
      request.onupgradeneeded = () => request.result.createObjectStore(STORE);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error ?? new Error("IndexedDB did not open."));
    });
    return opened;
  }

  async function run<R>(
    mode: IDBTransactionMode,
    action: (store: IDBObjectStore) => IDBRequest<R>,
  ): Promise<R> {
    const db = await database();
    return new Promise<R>((resolve, reject) => {
      const transaction = db.transaction(STORE, mode);
      const request = action(transaction.objectStore(STORE));
      const failed = () =>
        reject(request.error ?? transaction.error ?? new Error("IndexedDB refused the request."));
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = failed;
      transaction.onabort = failed;
    });
  }

  return {
    async get(key) {
      const value: unknown = await run("readonly", (store) => store.get(key));
      return accept(value) ? value : undefined;
    },
    async set(key, value) {
      await run("readwrite", (store) => store.put(value, key));
    },
    async add(key, value) {
      try {
        await run("readwrite", (store) => store.add(value, key));
      } catch (error) {
        if ((error as { name?: unknown } | null)?.name === "ConstraintError") {
          throw new StoreKeyExistsError(key);
        }
        throw error;
      }
    },
    async delete(key) {
      await run("readwrite", (store) => store.delete(key));
    },
  };
}
