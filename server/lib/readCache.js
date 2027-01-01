/**
 * Bounded in-memory TTL read cache with in-flight request coalescing
 * and monotonic epoch guarding against stale-read repopulation races.
 */
export function createReadCache({
  maxEntries = 64,
  ttlMs = 30_000,
  clone = (value) => value,
  shouldCache = () => true,
} = {}) {
  const entries = new Map();
  const inFlight = new Map();
  let epoch = 0;

  function pruneExpired(now) {
    for (const [key, entry] of entries) {
      if (entry.expiresAt <= now) entries.delete(key);
    }
  }

  function get(key) {
    const entry = entries.get(key);
    if (!entry) return undefined;
    if (entry.expiresAt <= Date.now()) {
      entries.delete(key);
      return undefined;
    }
    // Refresh LRU position on hit.
    entries.delete(key);
    entries.set(key, entry);
    return clone(entry.value);
  }

  function set(key, value) {
    if (!shouldCache(value) || maxEntries < 1) return;
    const now = Date.now();
    entries.delete(key);
    if (entries.size >= maxEntries) pruneExpired(now);
    while (entries.size >= maxEntries) {
      entries.delete(entries.keys().next().value);
    }
    entries.set(key, { value: clone(value), expiresAt: now + ttlMs });
  }

  function invalidate() {
    epoch += 1;
    entries.clear();
    inFlight.clear();
  }

  function invalidateKey(key) {
    epoch += 1;
    entries.delete(key);
    inFlight.delete(key);
  }

  async function getOrLoad(key, loader, { onLoaded } = {}) {
    const hit = get(key);
    if (hit !== undefined) return hit;

    const existing = inFlight.get(key);
    if (existing) return clone(await existing);

    const startEpoch = epoch;
    const pending = Promise.resolve().then(loader).then((value) => {
      if (epoch === startEpoch) {
        if (shouldCache(value)) set(key, value);
        if (onLoaded) onLoaded(value);
      }
      return value;
    });
    const tracked = pending.finally(() => {
      if (inFlight.get(key) === tracked) inFlight.delete(key);
    });
    inFlight.set(key, tracked);
    return clone(await tracked);
  }

  return {
    get,
    set,
    invalidate,
    invalidateKey,
    getOrLoad,
    getEpoch: () => epoch,
    size: () => entries.size,
  };
}
