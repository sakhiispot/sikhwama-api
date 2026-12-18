'use strict';

/**
 * A tiny in-memory stand-in for Firestore, used only by the tests.
 * Supports exactly the features the backend uses.
 */

const SENTINEL = Symbol('fieldValue');
let autoId = 0;

const FieldValue = {
  serverTimestamp: () => ({ [SENTINEL]: 'ts' }),
  increment: (n) => ({ [SENTINEL]: 'inc', n }),
  arrayUnion: (...v) => ({ [SENTINEL]: 'union', v }),
  arrayRemove: (...v) => ({ [SENTINEL]: 'remove', v }),
};

function resolve(current, value) {
  if (value && typeof value === 'object' && value[SENTINEL]) {
    switch (value[SENTINEL]) {
      case 'ts':
        return new Date();
      case 'inc':
        return (current || 0) + value.n;
      case 'union':
        return [...new Set([...(current || []), ...value.v])];
      case 'remove':
        return (current || []).filter((x) => !value.v.includes(x));
      default:
        throw new Error('unknown sentinel');
    }
  }
  return value;
}

function clone(v) {
  return v === undefined ? undefined : JSON.parse(JSON.stringify(v));
}

class Snap {
  constructor(ref, data) {
    this.ref = ref;
    this.id = ref.id;
    this._data = data;
    this.exists = data !== undefined;
  }
  data() {
    return clone(this._data);
  }
  get(field) {
    return this._data ? clone(this._data[field]) : undefined;
  }
}

class DocRef {
  constructor(db, path) {
    this.db = db;
    this.path = path;
    this.id = path.split('/').pop();
  }
  collection(name) {
    return new ColRef(this.db, `${this.path}/${name}`);
  }
  async get() {
    return new Snap(this, clone(this.db.store.get(this.path)));
  }
  async set(data) {
    this.db._set(this.path, data);
  }
  async update(data) {
    this.db._update(this.path, data);
  }
}

class Query {
  constructor(db, colPath, filters = [], max = Infinity) {
    this.db = db;
    this.colPath = colPath;
    this.filters = filters;
    this.max = max;
  }
  where(field, op, value) {
    if (op !== '==') throw new Error('only == supported');
    return new Query(this.db, this.colPath, [...this.filters, [field, value]], this.max);
  }
  limit(n) {
    return new Query(this.db, this.colPath, this.filters, n);
  }
  async get() {
    const docs = [];
    for (const [path, data] of this.db.store) {
      const parent = path.slice(0, path.lastIndexOf('/'));
      if (parent !== this.colPath) continue;
      if (this.filters.every(([f, v]) => data[f] === v)) docs.push(new Snap(new DocRef(this.db, path), clone(data)));
      if (docs.length >= this.max) break;
    }
    return { empty: docs.length === 0, docs, size: docs.length };
  }
}

class ColRef extends Query {
  constructor(db, path) {
    super(db, path);
    this.path = path;
  }
  doc(id) {
    return new DocRef(this.db, `${this.path}/${id || `auto${++autoId}`}`);
  }
  async add(data) {
    const ref = this.doc();
    await ref.set(data);
    return ref;
  }
}

class FakeDb {
  constructor() {
    this.store = new Map();
  }
  collection(path) {
    return new ColRef(this, path);
  }
  doc(path) {
    return new DocRef(this, path);
  }
  async getAll(...refs) {
    return Promise.all(refs.map((r) => r.get()));
  }
  _set(path, data) {
    const out = {};
    for (const [k, v] of Object.entries(data)) out[k] = resolve(undefined, v);
    this.store.set(path, clone(out));
  }
  _update(path, data) {
    const doc = this.store.get(path);
    if (!doc) throw new Error(`No document to update: ${path}`);
    for (const [key, v] of Object.entries(data)) {
      const parts = key.split('.');
      let obj = doc;
      for (const p of parts.slice(0, -1)) {
        if (typeof obj[p] !== 'object' || obj[p] === null) obj[p] = {};
        obj = obj[p];
      }
      const last = parts[parts.length - 1];
      obj[last] = resolve(obj[last], v);
    }
    this.store.set(path, clone(doc));
  }
  async runTransaction(fn) {
    const writes = [];
    const tx = {
      get: async (ref) => {
        if (writes.length) throw new Error('Transactions require all reads before writes');
        return ref.get();
      },
      update: (ref, data) => writes.push(() => this._update(ref.path, data)),
      set: (ref, data) => writes.push(() => this._set(ref.path, data)),
    };
    const result = await fn(tx);
    writes.forEach((w) => w());
    return result;
  }
}

function fakeMessaging() {
  const sent = [];
  return {
    sent,
    async sendEachForMulticast(msg) {
      sent.push(msg);
      return { responses: msg.tokens.map(() => ({ success: true })) };
    },
  };
}

module.exports = { FakeDb, FieldValue, fakeMessaging };
