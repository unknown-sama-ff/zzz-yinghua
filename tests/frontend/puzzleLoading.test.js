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
