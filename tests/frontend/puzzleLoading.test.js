import test from 'node:test';
import assert from 'node:assert/strict';
import { loadFrontend } from './loadFrontend.js';

const { createPuzzleGalleryPool, loadPuzzleGallery, loadPuzzleImage, listGalleryPage } = await loadFrontend(`
  export * from './src/lib/puzzleGallery';
  export { listGalleryPage } from './src/lib/galleryClient';
`);
const row = (id) => ({ id, image_url: `https://example.invalid/${id}.webp`, style: '影画合成', character_name: '角色', created_at: '' });
const tick = () => new Promise(setImmediate);

test('expired puzzle catalogues stay usable during refresh, including refresh failures', async () => {
  let now = 0; let calls = 0; let complete;
  const pool = createPuzzleGalleryPool(() => {
    calls++;
    return calls === 1 ? Promise.resolve([row(1)]) : new Promise((resolve, reject) => { complete = { resolve, reject }; });
  }, () => now);
  assert.deepEqual(await pool.get(), [row(1)]);
  assert.equal(calls, 1);
  now = 120001;
  assert.deepEqual(await pool.get(), [row(1)], 'a draw does not wait for the refresh');
  assert.deepEqual(await pool.get(), [row(1)]);
  assert.equal(calls, 2, 'refreshes are coalesced');
  complete.reject(new Error('offline')); await tick();
  assert.deepEqual(await pool.get(), [row(1)], 'a refresh failure preserves the last complete catalogue');
  complete.resolve([row(1), row(2)]); await tick();
  assert.deepEqual(await pool.get(), [row(1), row(2)]);
  assert.equal(calls, 3);
});

test('saving a gallery item invalidates the whole puzzle pool without letting an older refresh overwrite it', async () => {
  const loads = [];
  const pool = createPuzzleGalleryPool(() => new Promise((resolve) => loads.push(resolve)));
  const first = pool.get(); await tick();
  pool.invalidate();
  const second = pool.get(); await tick();
  loads[1]([row(2)]); assert.deepEqual(await second, [row(2)]);
  loads[0]([row(1)]); await first;
  assert.deepEqual(await pool.get(), [row(2)]);
});

test('puzzle pool prepend and remove update in-memory rows with zero extra fetches and dedupe by id and image_url', async () => {
  let calls = 0;
  const pool = createPuzzleGalleryPool(async () => {
    calls++;
    return [row(2), row(1)];
  }, () => 1000);

  assert.deepEqual(await pool.get(), [row(2), row(1)]);
  assert.equal(calls, 1);

  // Prepending a valid new row adds it to the front without refetching.
  pool.prepend(row(3));
  assert.deepEqual((await pool.get()).map((item) => item.id), [3, 2, 1]);
  assert.equal(calls, 1);

  // Deduplicates by String(id) even when numeric and string ids collide.
  const updatedTwo = { ...row('2'), image_url: 'https://example.invalid/2-v2.webp' };
  pool.prepend(updatedTwo);
  assert.deepEqual(await pool.get(), [updatedTwo, row(3), row(1)]);

  // Deduplicates by image_url matching eligiblePuzzleImages uniqueness.
  const sameUrl = { ...row(99), image_url: row(1).image_url };
  pool.prepend(sameUrl);
  assert.deepEqual(await pool.get(), [sameUrl, updatedTwo, row(3)]);

  // Ineligible rows (empty or whitespace image_url) are ignored without fetching.
  pool.prepend({ ...row(100), image_url: '' });
  pool.prepend({ ...row(101), image_url: '   ' });
  assert.deepEqual((await pool.get()).map((item) => item.id), [99, '2', 3]);

  // Removing matches both string and numeric ids with zero fetches.
  pool.remove(2);
  pool.remove('99');
  assert.deepEqual(await pool.get(), [row(3)]);
  assert.equal(calls, 1);
});

test('puzzle pool prepend and remove fall back to invalidate when unloaded or while a load/refresh is in flight', async () => {
  // 1. Before initial load (rows === null): prepend/remove do not fabricate a partial pool.
  let coldCalls = 0;
  const coldPool = createPuzzleGalleryPool(async () => {
    coldCalls++;
    return [row(10), row(11)];
  }, () => 0);
  coldPool.prepend(row(12));
  coldPool.remove(10);
  assert.equal(coldCalls, 0);
  assert.deepEqual(await coldPool.get(), [row(10), row(11)]);
  assert.equal(coldCalls, 1);

  // 2. While initial load is in flight (rows === null && pending !== null): stale response cannot cache.
  const initialLoads = [];
  const initialPool = createPuzzleGalleryPool(() => new Promise((resolve) => initialLoads.push(resolve)), () => 0);
  const first = initialPool.get(); await tick();
  initialPool.prepend(row(2));
  const second = initialPool.get(); await tick();
  initialLoads[1]([row(2), row(1)]);
  assert.deepEqual(await second, [row(2), row(1)]);
  initialLoads[0]([row(1)]); await first;
  assert.deepEqual(await initialPool.get(), [row(2), row(1)]);

  // 3. During an expired 120s background refresh (rows !== null && pending !== null):
  //    prepend and remove both invalidate so stale refresh results never clobber or resurrect items.
  let now = 0;
  const refreshLoads = [];
  const refreshPool = createPuzzleGalleryPool(() => new Promise((resolve) => refreshLoads.push(resolve)), () => now);
  const initPromise = refreshPool.get(); await tick();
  refreshLoads[0]([row(1), row(2)]);
  assert.deepEqual(await initPromise, [row(1), row(2)]);

  // Trigger background refresh after TTL expires.
  now = 120001;
  assert.deepEqual(await refreshPool.get(), [row(1), row(2)]);
  await tick();
  assert.equal(refreshLoads.length, 2);

  // Prepend while refresh is in flight -> invalidates; stale refresh [row(1), row(2)] is discarded.
  refreshPool.prepend(row(3));
  refreshLoads[1]([row(1), row(2)]); await tick();
  const afterPrepend = refreshPool.get(); await tick();
  assert.equal(refreshLoads.length, 3);
  refreshLoads[2]([row(3), row(1), row(2)]);
  assert.deepEqual(await afterPrepend, [row(3), row(1), row(2)]);

  // Trigger another background refresh, then remove while in flight -> stale refresh cannot resurrect row(1).
  now = 250000;
  assert.deepEqual(await refreshPool.get(), [row(3), row(1), row(2)]);
  await tick();
  assert.equal(refreshLoads.length, 4);

  refreshPool.remove(1);
  refreshLoads[3]([row(3), row(1), row(2)]); await tick();
  const afterRemove = refreshPool.get(); await tick();
  assert.equal(refreshLoads.length, 5);
  refreshLoads[4]([row(3), row(2)]);
  assert.deepEqual(await afterRemove, [row(3), row(2)]);
});

test('puzzle catalogue requests omit heavyweight prompt metadata while ordinary gallery requests stay unchanged', async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(url);
    return { ok: true, json: async () => ({ ok: true, rows: [row(1)], hasMore: false }) };
  };
  const rows = await loadPuzzleGallery();
  assert.ok(urls[0].endsWith('/gallery?limit=1000&offset=0&purpose=puzzle'));
  assert.equal(rows[0].prompt, ''); assert.equal(rows[0].provider, '');
  await listGalleryPage({ limit: 20, offset: 2 });
  assert.ok(urls[1].endsWith('/gallery?limit=20&offset=2'));
});

test('large puzzle pools retry from scratch after a dropped page and cache all 10000 images', async () => {
  const rows = Array.from({ length: 10000 }, (_, i) => row(i + 1));
  let requests = 0;
  const pool = createPuzzleGalleryPool(() => loadPuzzleGallery(async ({ offset, limit }) => {
    if (++requests === 2) throw new Error('offline');
    const end = offset + limit;
    return { rows: rows.slice(offset, end), hasMore: end < rows.length };
  }));
  await assert.rejects(pool.get(), /offline/);
  const complete = await pool.get();
  assert.deepEqual(complete, rows);
  assert.equal(await pool.get(), complete);
  assert.equal(requests, 12);
});

function imageEnvironment(t) {
  const originals = { window: globalThis.window, Image: globalThis.Image };
  t.after(() => Object.assign(globalThis, originals));
  const timers = new Map(); const images = [];
  let id = 0;
  globalThis.window = {
    setTimeout(callback, ms) { timers.set(++id, { callback, ms }); return id; },
    clearTimeout(key) { timers.delete(key); },
  };
  globalThis.Image = class {
    constructor() { this.naturalWidth = 640; this.naturalHeight = 360; images.push(this); }
    set src(value) { this.value = value; }
    get src() { return this.value; }
  };
  const fire = (ms) => {
    const [key, timer] = [...timers].find(([, timer]) => timer.ms === ms) ?? [];
    assert.ok(timer, `expected a ${ms} ms timer`); timers.delete(key); timer.callback();
  };
  return { timers, images, fire };
}

test('a fast direct image avoids the proxy and clears its timers', async (t) => {
  const { images, timers } = imageEnvironment(t);
  const pending = loadPuzzleImage('https://example.invalid/direct.webp');
  images[0].onload();
  assert.deepEqual(await pending, { src: 'https://example.invalid/direct.webp', width: 640, height: 360 });
  assert.equal(images.length, 1); assert.equal(timers.size, 0);
  const relative = loadPuzzleImage('/local-gallery.webp');
  images[1].onload();
  assert.equal((await relative).src, '/local-gallery.webp');
  assert.equal(images[1].src, '/local-gallery.webp', 'the winning image is retained even with a relative source');
});

test('a stalled direct image gets a proxy after 750 ms rather than waiting eight seconds', async (t) => {
  const { images, timers, fire } = imageEnvironment(t);
  const pending = loadPuzzleImage('https://example.invalid/stalled.webp');
  fire(750);
  assert.equal(images.length, 2);
  assert.match(images[1].src, /\/proxy-image\?url=/);
  images[1].onload();
  assert.equal((await pending).src, images[1].src);
  assert.equal(images[0].src, '', 'the losing download is cancelled');
  assert.equal(images[0].onload, null); assert.equal(timers.size, 0);
});

test('proxy errors do not discard a working direct load, while double failures and timeouts release both images', async (t) => {
  const { images, timers, fire } = imageEnvironment(t);
  const pending = loadPuzzleImage('https://example.invalid/race.webp');
  fire(750); images[1].onerror(); images[0].onload();
  assert.equal((await pending).src, 'https://example.invalid/race.webp');
  const failed = loadPuzzleImage('https://example.invalid/broken.webp');
  images[2].onerror(); assert.equal(images.length, 4); images[3].onerror();
  await assert.rejects(failed, /暂时无法加载/);
  const expired = loadPuzzleImage('https://example.invalid/timeout.webp');
  fire(750); fire(15000);
  await assert.rejects(expired, /暂时无法加载/);
  assert.equal(timers.size, 0);
  assert.equal(images[4].onload, null); assert.equal(images[5].onload, null);
});
