// In-memory IndexedDB and chrome.storage.local stand-ins for Node tests.

class MemoryDatabase {
  constructor() {
    this.stores = new Map();
    this.objectStoreNames = { contains: (name) => this.stores.has(name) };
  }
  createObjectStore(name, { keyPath }) {
    this.stores.set(name, { keyPath, values: new Map(), indexes: new Map() });
    return new MemoryObjectStore(this, name, null);
  }
  transaction(names, mode) {
    return new MemoryTransaction(this, names, mode);
  }
}

class MemoryTransaction {
  constructor(database, names, mode) {
    this.database = database;
    this.names = names;
    this.mode = mode;
    this.pending = 0;
    this.completeScheduled = false;
  }
  objectStore(name) {
    if (!this.names.includes(name)) throw new Error(`Store ${name} is outside the transaction.`);
    return new MemoryObjectStore(this.database, name, this);
  }
  request(operation) {
    const request = { result: undefined, error: null, onsuccess: null, onerror: null };
    this.pending += 1;
    queueMicrotask(() => {
      try {
        request.result = operation();
        request.onsuccess?.();
      } catch (error) {
        request.error = error;
        request.onerror?.();
      } finally {
        this.pending -= 1;
        this.complete();
      }
    });
    return request;
  }
  abort() {
    this.onabort?.();
  }
  complete() {
    if (this.pending || this.completeScheduled) return;
    this.completeScheduled = true;
    queueMicrotask(() => {
      this.completeScheduled = false;
      if (!this.pending) this.oncomplete?.();
    });
  }
}

class MemoryObjectStore {
  constructor(database, name, transaction) {
    this.database = database;
    this.name = name;
    this.transaction = transaction;
  }
  get store() { return this.database.stores.get(this.name); }
  get(key) {
    return this.transaction.request(() => structuredClone(this.store.values.get(key)));
  }
  getAll() {
    return this.transaction.request(() => [...this.store.values.values()].map((value) => structuredClone(value)));
  }
  add(value) { return this.write(value, true); }
  put(value) { return this.write(value, false); }
  delete(key) {
    return this.transaction.request(() => this.store.values.delete(key));
  }
  createIndex(name, keyPath) {
    this.store.indexes.set(name, keyPath);
    return this;
  }
  index(name) {
    const keyPath = this.store.indexes.get(name);
    return {
      getAll: (query) => this.transaction.request(() =>
        [...this.store.values.values()]
          .filter((value) => value[keyPath] === query)
          .map((value) => structuredClone(value))
      )
    };
  }
  write(value, rejectDuplicate) {
    return this.transaction.request(() => {
      if (this.transaction.mode !== "readwrite") throw new Error("Readonly transaction cannot write.");
      const key = value[this.store.keyPath];
      if (rejectDuplicate && this.store.values.has(key)) throw new Error(`Duplicate key: ${key}`);
      this.store.values.set(key, structuredClone(value));
      return key;
    });
  }
}

export function installMemoryIndexedDB() {
  const database = new MemoryDatabase();
  globalThis.indexedDB = {
    open: () => {
      const request = { result: database, error: null };
      queueMicrotask(() => {
        if (!database.stores.size) request.onupgradeneeded?.();
        request.onsuccess?.();
      });
      return request;
    }
  };
  return database;
}

export function memoryStorageArea() {
  const localValues = new Map();
  return {
    async get(key) { return { [key]: localValues.get(key) }; },
    async set(values) { for (const [key, value] of Object.entries(values)) localValues.set(key, value); },
    async remove(key) { localValues.delete(key); }
  };
}
