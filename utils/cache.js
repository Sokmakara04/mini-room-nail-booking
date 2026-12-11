/**
 * Lightweight, serverless-safe in-memory TTL cache for public/reference data ONLY.
 * Never store private customer bookings, admin records, or sensitive tokens here.
 */

const store = new Map();

function get(key) {
  const entry = store.get(key);
  if (!entry) return undefined;
  if (entry.expiresAt && Date.now() > entry.expiresAt) {
    store.delete(key);
    return undefined;
  }
  return entry.value;
}

function set(key, value, ttlMs = 60000) {
  store.set(key, {
    value,
    expiresAt: ttlMs > 0 ? Date.now() + ttlMs : 0
  });
  return value;
}

function del(key) {
  store.delete(key);
}

function invalidatePrefix(prefix) {
  for (const key of store.keys()) {
    if (key.startsWith(prefix)) {
      store.delete(key);
    }
  }
}

function clearAll() {
  store.clear();
}

module.exports = {
  get,
  set,
  del,
  invalidatePrefix,
  clearAll
};
