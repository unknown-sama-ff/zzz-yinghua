import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import sharp from 'sharp';
import { once } from 'node:events';
import {
  GalleryStorageError,
  deleteGalleryItem,
  galleryThumbnails,
  getGalleryImage,
  listGallery,
  listGalleryPage,
  resetGalleryCacheForTests,
  saveGalleryItem,
  setGalleryClientForTests,
} from './gallery.js';

const bytes = await sharp({ create: { width: 1200, height: 800, channels: 3, background: '#9275b0' } }).png().toBuffer();
const input = { imageBase64: bytes.toString('base64'), style: '海报版', deleteToken: 'gallery-test-delete-token' };
// Genuine two-frame GIF with red/blue frames and distinct 40/90ms delays.
const animatedGif = Buffer.from('R0lGODlhAgABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFBAAAACwAAAAAAgABAAACAkwKACH5BAUJAAAALAAAAAACAAEAgExpcQAA/wICTAoAOw==', 'base64');

test('puzzle catalogues read every style but skip prompt/provider data without changing gallery pagination', async () => {
  const calls = [];
  const client = { from: (table) => {
    assert.equal(table, 'gallery');
    return { select(fields, options) {
      const order = [];
      return {
        order(field, options) { order.push([field, options]); return this; },
        async range(start, end) {
          calls.push({ fields, options, order, start, end });
          return { data: [], error: null };
        },
      };
    } };
  } };
  await listGallery(200, 400, { puzzle: true, client });
  await listGallery(60, 0, { client });
  assert.equal(calls[0].fields, 'id, image_url, style, character_name, created_at');
  assert.equal(calls[0].start, 400); assert.equal(calls[0].end, 599);
  assert.deepEqual(calls[0].order, [['created_at', { ascending: false }], ['id', { ascending: false }]]);
  assert.deepEqual(calls[0].options, { count: 'exact' });
  assert.equal(calls[1].options, undefined);
  assert.deepEqual(calls[1].order, [['created_at', { ascending: false }]]);
  assert.equal(calls[1].fields, 'id, image_url, style, character_name, prompt, provider, created_at');
});

test('puzzle pagination handles smaller database caps, exact boundaries and missing totals', async () => {
  const rows = Array.from({ length: 10000 }, (_, i) => ({ id: i + 1 }));
  let cap = 1000, count = rows.length;
  const client = {
    from() { return this; }, select() { return this; }, order() { return this; },
    async range(start, end) {
      return { data: rows.slice(start, Math.min(end + 1, start + cap)), count };
    },
  };
  const page = (offset) => listGalleryPage({ purpose: 'puzzle', limit: '9999', offset: String(offset) }, client);
  assert.equal((await listGalleryPage({ limit: '9999' }, client)).rows.length, 200);
  assert.equal((await page(0)).rows.length, 1000);
  assert.equal((await page(9000)).hasMore, false);
  cap = 400;
  assert.equal((await page(9200)).hasMore, true);
  assert.equal((await page(9600)).hasMore, false);
  count = null;
  assert.equal((await page(9600)).hasMore, true);
  assert.equal((await page(10000)).hasMore, false);
});
function storage({ uploadFailure, insertFailure } = {}) {
  const uploaded = [], removed = []; let saved;
  const bucket = { async upload(path, bytes, options) { uploaded.push({ path, bytes, options }); if (uploaded.length === 2 && uploadFailure) { if (uploadFailure === 'reject') throw new Error('network'); return { error: { message: 'storage unavailable' } }; } return { error: null }; },
    getPublicUrl: (path) => ({ data: { publicUrl: 'https://storage.example/storage/v1/object/public/gallery-images/' + path } }),
    async remove(paths) { removed.push(paths); return { error: null }; } };
  const client = { storage: { from: () => bucket }, from: () => ({
    insert(row) { saved = { ...row, id: 712, created_at: '' }; return { select: () => ({ single: async () => ({ data: saved, error: insertFailure ? { message: 'DB unavailable' } : null }) }) }; },
    select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: saved, error: null }) }) }),
    delete: () => ({ eq: async () => ({ error: null }) }),
  }) };
  return { client, uploaded, removed };
}

test('saving a gallery image uploads original plus thumbnail; deleting owns and removes both', async () => {
  const fake = storage(); const row = await saveGalleryItem(input, fake.client);
  assert.equal(fake.uploaded.length, 2); assert.match(fake.uploaded[0].path, /-full\.webp$/); assert.match(fake.uploaded[1].path, /-thumb\.webp$/);
  assert.equal(fake.uploaded[0].options.cacheControl, '31536000');
  assert.equal((await sharp(fake.uploaded[0].bytes).metadata()).width, 1200);
  assert.equal((await sharp(fake.uploaded[1].bytes).metadata()).width, 640);
  assert.equal(await galleryThumbnails.get(row.id), fake.uploaded[1].bytes, 'fresh save primes the thumbnail cache');
  assert.equal((await deleteGalleryItem({ id: row.id, deleteToken: 'wrong-delete-token' }, fake.client)).reason, 'forbidden'); assert.equal(fake.removed.length, 0);
  assert.deepEqual(await deleteGalleryItem({ id: row.id, deleteToken: input.deleteToken }, fake.client), { ok: true });
  assert.deepEqual(fake.removed[0], fake.uploaded.map((item) => item.path));
});

test('both derivative objects are rolled back on storage errors, network rejection or DB failure', async () => {
  for (const options of [{ uploadFailure: true }, { uploadFailure: 'reject' }, { insertFailure: true }]) {
    const fake = storage(options);
    await assert.rejects(saveGalleryItem(input, fake.client));
    assert.deepEqual(fake.removed[0], fake.uploaded.map((item) => item.path));
  }
});

test('saveGalleryItem uploads full image and thumbnail concurrently while preserving call order', async (t) => {
  const tinyPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#9275b0' } }).png().toBuffer();
  const delayMs = 80;
  const uploaded = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let firstStart = Infinity;
  let lastEnd = 0;
  const bucket = {
    async upload(path, bytes, options) {
      uploaded.push({ path, bytes, options });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      firstStart = Math.min(firstStart, performance.now());
      await new Promise((resolve) => setTimeout(resolve, delayMs));
      lastEnd = Math.max(lastEnd, performance.now());
      inFlight -= 1;
      return { error: null };
    },
    getPublicUrl: (path) => ({ data: { publicUrl: 'https://storage.example/storage/v1/object/public/gallery-images/' + path } }),
    async remove() { return { error: null }; },
  };
  const client = {
    storage: { from: () => bucket },
    from: () => ({
      insert(row) {
        const saved = { ...row, id: 713, created_at: '' };
        return { select: () => ({ single: async () => ({ data: saved, error: null }) }) };
      },
    }),
  };
  t.after(() => galleryThumbnails.invalidate(713));

  const row = await saveGalleryItem({ ...input, imageBase64: tinyPng.toString('base64') }, client);
  const uploadSpan = lastEnd - firstStart;
  assert.equal(row.id, 713);
  assert.equal(uploaded.length, 2);
  assert.match(uploaded[0].path, /-full\.webp$/);
  assert.match(uploaded[1].path, /-thumb\.webp$/);
  assert.equal(maxInFlight, 2, 'full and thumbnail uploads must overlap concurrently');
  assert.ok(uploadSpan < delayMs * 1.8, `expected concurrent upload span < ${delayMs * 1.8}ms, got ${uploadSpan.toFixed(1)}ms`);
});

test('saveGalleryItem waits for slow in-flight upload to settle before rolling back on fast sibling failure', async () => {
  const tinyPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#9275b0' } }).png().toBuffer();
  for (const mode of ['error', 'reject']) {
    const uploaded = [];
    const removed = [];
    const events = [];
    let upload1Settled = false;
    let upload1SettledBeforeRemove = false;
    const bucket = {
      async upload(path) {
        const idx = uploaded.length;
        uploaded.push(path);
        if (idx === 0) {
          await new Promise((resolve) => setTimeout(resolve, 60));
          upload1Settled = true;
          events.push('upload1-settled');
          return { error: null };
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
        events.push('upload2-failed');
        if (mode === 'reject') throw new Error('network down');
        return { error: { message: 'thumb upload failed' } };
      },
      getPublicUrl: (path) => ({ data: { publicUrl: 'https://storage.example/storage/v1/object/public/gallery-images/' + path } }),
      async remove(paths) {
        upload1SettledBeforeRemove = upload1Settled;
        events.push('remove');
        removed.push(paths);
        return { error: null };
      },
    };
    const client = {
      storage: { from: () => bucket },
      from: () => ({ insert() { throw new Error('DB insert must not run on upload failure'); } }),
    };

    await assert.rejects(
      saveGalleryItem({ ...input, imageBase64: tinyPng.toString('base64') }, client),
      mode === 'error' ? GalleryStorageError : /network down/,
    );
    assert.equal(upload1SettledBeforeRemove, true, `mode=${mode}: remove must wait until upload #1 settles`);
    assert.deepEqual(events, ['upload2-failed', 'upload1-settled', 'remove']);
    assert.deepEqual(removed, [uploaded]);
  }
});

test('saving detected GIF preserves every frame and timing while storing a static first-frame thumbnail', async () => {
  const fake = storage();
  const row = await saveGalleryItem({ ...input, imageBase64: animatedGif.toString('base64'), mime: 'image/png' }, fake.client);
  const [full, thumb] = fake.uploaded;
  assert.match(row.image_url, /-full\.gif$/);
  assert.match(full.path, /-full\.gif$/);
  assert.equal(full.options.contentType, 'image/gif');
  assert.deepEqual(full.bytes, animatedGif);
  const meta = await sharp(full.bytes, { animated: true }).metadata();
  assert.equal(meta.pages, 2); assert.deepEqual(meta.delay, [40, 90]); assert.equal(meta.loop, 0);
  assert.equal(thumb.options.contentType, 'image/webp'); assert.match(thumb.path, /-thumb\.webp$/);
  const preview = await sharp(thumb.bytes).metadata();
  assert.equal(preview.format, 'webp'); assert.equal(preview.pages || 1, 1);
  assert.equal(preview.width, 2); assert.equal(preview.height, 1);
  const { data } = await sharp(thumb.bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0] > 240 && data[2] < 20, 'thumbnail shows the red first frame');
  assert.equal(await galleryThumbnails.get(row.id), thumb.bytes);
  await deleteGalleryItem({ id: row.id, deleteToken: input.deleteToken }, fake.client);
  assert.deepEqual(fake.removed[0], [full.path, thumb.path]);
});

test('large GIF uploads use a smaller animated WebP with proportional dimensions and original timing', async () => {
  const width = 1600, height = 900;
  const frameBytes = width * height * 3;
  const frames = Buffer.alloc(frameBytes * 2);
  frames.fill(Buffer.from([240, 40, 30]), 0, frameBytes);
  frames.fill(Buffer.from([30, 80, 180]), frameBytes);
  const gif = await sharp(frames, { raw: { width, height: height * 2, channels: 3, pageHeight: height } })
    .gif({ delay: [40, 90], loop: 2, keepDuplicateFrames: true }).toBuffer();
  const fake = storage();
  const row = await saveGalleryItem({ ...input, imageBase64: gif.toString('base64') }, fake.client);
  const [full, thumb] = fake.uploaded;
  assert.match(row.image_url, /-animated-full\.webp$/);
  assert.equal(full.options.contentType, 'image/webp');
  assert.ok(full.bytes.length < gif.length, 'gallery animation must be smaller than the uploaded GIF');
  const meta = await sharp(full.bytes, { animated: true }).metadata();
  assert.equal(meta.format, 'webp'); assert.equal(meta.width, 1024); assert.equal(meta.pageHeight, 576);
  assert.equal(meta.pages, 2); assert.deepEqual(meta.delay, [40, 90]); assert.equal(meta.loop, 2);
  assert.match(thumb.path, /-animated-thumb\.webp$/);
  const thumbnail = await sharp(thumb.bytes).metadata();
  assert.equal(thumbnail.pages || 1, 1); assert.equal(thumbnail.width, 640); assert.equal(thumbnail.height, 360);
});

test('animated WebP encoding preserves visible pixels and alpha when resizing is unnecessary, including resaves', async () => {
  const width = 256, height = 128, pages = 3;
  const frames = Buffer.alloc(width * height * pages * 4);
  for (let frame = 0; frame < pages; frame++) for (let y = 20; y < 90; y++) for (let x = 10 + frame * 35; x < 100 + frame * 35; x++) {
    frames.set([240, 40 + frame * 30, 70, 255], ((frame * height + y) * width + x) * 4);
  }
  const gif = await sharp(frames, { raw: { width, height: height * pages, channels: 4, pageHeight: height } })
    .gif({ delay: [40, 90, 150], loop: 0, keepDuplicateFrames: true }).toBuffer();
  const fake = storage();
  await saveGalleryItem({ ...input, imageBase64: gif.toString('base64') }, fake.client);
  const full = fake.uploaded[0];
  assert.equal((await sharp(full.bytes).metadata()).format, 'webp');
  const before = await sharp(gif, { animated: true }).ensureAlpha().raw().toBuffer();
  const after = await sharp(full.bytes, { animated: true }).ensureAlpha().raw().toBuffer();
  assert.equal(after.length, before.length);
  for (let i = 0; i < before.length; i += 4) {
    assert.equal(after[i + 3], before[i + 3]);
    if (before[i + 3]) assert.deepEqual(after.subarray(i, i + 4), before.subarray(i, i + 4));
  }
  const resaved = storage();
  await saveGalleryItem({ ...input, imageBase64: full.bytes.toString('base64') }, resaved.client);
  const meta = await sharp(resaved.uploaded[0].bytes, { animated: true }).metadata();
  assert.equal(meta.pages, 3); assert.deepEqual(meta.delay, [40, 90, 150]); assert.equal(meta.loop, 0);
});

test('claimed MIME types cannot bypass raster validation and GIFs reject trailing data or excessive decode work', async () => {
  const largeCanvas = Buffer.from(animatedGif);
  largeCanvas.writeUInt16LE(6000, 6); largeCanvas.writeUInt16LE(6000, 8);
  const corruptSecondFrame = Buffer.from(animatedGif);
  corruptSecondFrame[corruptSecondFrame.length - 6] = 12; // Invalid LZW size after a valid first frame.
  const framePixels = Buffer.alloc(65 * 3);
  for (let frame = 0; frame < 65; frame++) framePixels[frame * 3 + frame % 2] = 255;
  const tooManyFrames = await sharp(framePixels, { raw: { width: 1, height: 65, channels: 3, pageHeight: 1 } }).gif({ delay: 40 }).toBuffer();
  assert.equal((await sharp(tooManyFrames).metadata()).pages, 65);
  for (const invalid of [Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"/>'),
    Buffer.from('GIF89a<script>invalid</script>'), Buffer.concat([animatedGif, Buffer.from('<script>trailing</script>')]),
    animatedGif.subarray(0, -1), corruptSecondFrame, largeCanvas, tooManyFrames]) {
    const fake = storage();
    await assert.rejects(saveGalleryItem({ ...input, imageBase64: invalid.toString('base64'), mime: 'image/gif' }, fake.client), /图片数据无效/);
    assert.equal(fake.uploaded.length, 0);
  }
  const fake = storage();
  await saveGalleryItem({ ...input, mime: 'image/gif' }, fake.client);
  assert.match(fake.uploaded[0].path, /-full\.webp$/);
  assert.equal(fake.uploaded[0].options.contentType, 'image/webp');
  const maxFrames = await sharp(framePixels.subarray(0, 64 * 3), { raw: { width: 1, height: 64, channels: 3, pageHeight: 1 } }).gif({ delay: 40 }).toBuffer();
  const maxFake = storage();
  await saveGalleryItem({ ...input, imageBase64: maxFrames.toString('base64') }, maxFake.client);
  assert.equal((await sharp(maxFake.uploaded[0].bytes, { animated: true }).metadata()).pages, 64);
});

test('animated WebP rejects trailing content, truncation, excessive frames and oversized logical canvases', async () => {
  const webp = await sharp(animatedGif, { animated: true }).webp({ lossless: true }).toBuffer();
  const canvas = Buffer.from(webp);
  assert.equal(canvas.toString('ascii', 12, 16), 'VP8X');
  canvas.writeUIntLE(5999, 24, 3); canvas.writeUIntLE(5999, 27, 3);
  const pixels = Buffer.alloc(65 * 3);
  for (let i = 0; i < 65; i++) pixels[i * 3 + i % 2] = 255;
  const frames = await sharp(pixels, { raw: { width: 1, height: 65, channels: 3, pageHeight: 1 } })
    .webp({ lossless: true, delay: 40 }).toBuffer();
  assert.equal((await sharp(frames).metadata()).pages, 65);
  for (const invalid of [Buffer.concat([webp, Buffer.from('<script>trailing</script>')]), webp.subarray(0, -8), canvas, frames]) {
    const fake = storage();
    await assert.rejects(saveGalleryItem({ ...input, imageBase64: invalid.toString('base64') }, fake.client), /图片数据无效/);
    assert.equal(fake.uploaded.length, 0);
  }
});

test('thumbnail HTTP route serves bounded raster content and rejects invalid IDs before storage lookup', async (t) => {
  process.env.VERCEL = '1';
  const { default: app } = await import('./index.js');
  const thumb = await sharp(bytes).resize(640, 640, { fit: 'inside' }).webp().toBuffer();
  galleryThumbnails.prime({ id: 99123, image_url: 'https://storage.example/route-test-full.webp' }, thumb);
  t.after(() => galleryThumbnails.invalidate(99123));
  const server = app.listen(0, '127.0.0.1'); await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const response = await fetch(base + '/api/gallery/99123/thumbnail');
  assert.equal(response.status, 200); assert.equal(response.headers.get('content-type'), 'image/webp');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff'); assert.match(response.headers.get('cache-control'), /max-age=3600/);
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), thumb);
  const invalid = await fetch(base + '/api/gallery/bad!/thumbnail');
  assert.equal(invalid.status, 400); assert.equal((await invalid.json()).code, 'INVALID_INPUT');
});

function createGalleryMockClient({
  initialRows = [],
  onList,
  onImageLookup,
  deleteToken = input.deleteToken,
} = {}) {
  let rows = initialRows.map((row) => ({ ...row }));
  let listCalls = 0;
  let imageCalls = 0;
  let nextId = 900;
  const tokenHash = crypto.createHash('sha256').update(deleteToken).digest('hex');

  const bucket = {
    async upload() { return { error: null }; },
    getPublicUrl: (path) => ({ data: { publicUrl: 'https://storage.example/storage/v1/object/public/gallery-images/' + path } }),
    async remove() { return { error: null }; },
  };

  const client = {
    storage: { from: () => bucket },
    from(table) {
      assert.equal(table, 'gallery');
      return {
        select(fields, options) {
          if (fields === 'image_url, style') {
            return {
              eq(_col, id) {
                return {
                  async maybeSingle() {
                    imageCalls += 1;
                    if (onImageLookup) return onImageLookup({ id, rows, imageCalls });
                    const found = rows.find((item) => String(item.id) === String(id));
                    return { data: found ? { image_url: found.image_url, style: found.style } : null, error: null };
                  },
                };
              },
            };
          }
          if (fields === 'id, image_url, delete_token_hash') {
            return {
              eq(_col, id) {
                return {
                  async maybeSingle() {
                    const found = rows.find((item) => String(item.id) === String(id));
                    return {
                      data: found ? { id: found.id, image_url: found.image_url, delete_token_hash: found.delete_token_hash || tokenHash } : null,
                      error: null,
                    };
                  },
                };
              },
            };
          }
          return {
            order() { return this; },
            async range(start, end) {
              listCalls += 1;
              if (onList) return onList({ start, end, fields, options, rows, listCalls });
              const slice = rows.slice(start, end + 1);
              return { data: slice, count: rows.length, error: null };
            },
          };
        },
        insert(row) {
          const saved = { ...row, id: nextId++, created_at: new Date().toISOString() };
          return {
            select: () => ({
              async single() {
                rows = [saved, ...rows];
                return { data: saved, error: null };
              },
            }),
          };
        },
        delete() {
          return {
            async eq(_col, id) {
              rows = rows.filter((item) => String(item.id) !== String(id));
              return { error: null };
            },
          };
        },
      };
    },
  };

  return {
    client,
    get listCalls() { return listCalls; },
    get imageCalls() { return imageCalls; },
    setRows(next) { rows = next.map((row) => ({ ...row })); },
  };
}

test('listGalleryPage caches repeated reads, coalesces concurrent reads, protects against mutation, and expires after TTL', async (t) => {
  t.after(() => setGalleryClientForTests(null));
  t.mock.timers.enable({ apis: ['Date'] });
  const mock = createGalleryMockClient({
    initialRows: [
      { id: 101, image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/101-full.webp', style: '影画版', character_name: '星见雅' },
      { id: 102, image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/102-full.webp', style: '海报版', character_name: '安比' },
    ],
    async onList({ start, end, rows }) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { data: rows.slice(start, end + 1), count: rows.length, error: null };
    },
  });
  setGalleryClientForTests(mock.client);

  // 10 simultaneous calls coalesce into 1 DB query.
  const concurrent = await Promise.all(
    Array.from({ length: 10 }, () => listGalleryPage({ limit: '20', offset: '0' })),
  );
  assert.equal(mock.listCalls, 1, '10 simultaneous reads must coalesce into a single DB query');
  for (const page of concurrent) assert.equal(page.rows.length, 2);

  // Mutating a returned page/row must not affect subsequent callers or cached state.
  concurrent[0].rows[0].style = 'MUTATED';
  concurrent[0].rows.push({ id: 999 });
  const repeated = await listGalleryPage({ limit: '20', offset: '0' });
  assert.equal(mock.listCalls, 1, 'repeated read within TTL must hit page cache');
  assert.equal(repeated.rows.length, 2);
  assert.equal(repeated.rows[0].style, '影画版');

  // Advancing past the 30s TTL triggers a fresh DB query.
  t.mock.timers.tick(30_001);
  await listGalleryPage({ limit: '20', offset: '0' });
  assert.equal(mock.listCalls, 2, 'read after TTL expiry must requery DB');
});

test('getGalleryImage hits metadata cache populated by listGalleryPage and saveGalleryItem, normalizes IDs, and coalesces misses', async (t) => {
  t.after(() => {
    setGalleryClientForTests(null);
    galleryThumbnails.invalidate(900);
  });
  const tinyPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#336699' } }).png().toBuffer();
  const mock = createGalleryMockClient({
    initialRows: [
      { id: 42, image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/42-full.webp', style: '影画版' },
      { id: 43, image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/43-full.webp', style: '海报版' },
    ],
    async onImageLookup({ id, rows }) {
      await new Promise((resolve) => setTimeout(resolve, 20));
      const found = rows.find((item) => String(item.id) === String(id));
      return { data: found ? { image_url: found.image_url, style: found.style } : null, error: null };
    },
  });
  setGalleryClientForTests(mock.client);

  // Listing gallery populates metadata cache so getGalleryImage needs 0 DB queries.
  await listGalleryPage({ limit: '20', offset: '0' });
  assert.equal(mock.listCalls, 1);
  assert.equal(mock.imageCalls, 0);

  const byString = await getGalleryImage('42');
  const byNumber = await getGalleryImage(42);
  assert.equal(mock.imageCalls, 0, 'getGalleryImage must hit metadata cache populated by listGalleryPage');
  assert.deepEqual(byString, { image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/42-full.webp', style: '影画版' });
  assert.deepEqual(byNumber, byString);

  // Returned metadata copy must be mutation-safe.
  byString.style = 'MUTATED';
  assert.equal((await getGalleryImage(42)).style, '影画版');

  // saveGalleryItem primes metadata cache and invalidates page cache.
  const saved = await saveGalleryItem({ ...input, imageBase64: tinyPng.toString('base64'), style: '海报版' });
  const savedMeta = await getGalleryImage(String(saved.id));
  assert.equal(mock.imageCalls, 0, 'saveGalleryItem must prime metadata cache');
  assert.equal(savedMeta.image_url, saved.image_url);
  assert.equal(savedMeta.style, '海报版');

  // Reset cache and verify concurrent getGalleryImage misses coalesce into 1 DB query.
  resetGalleryCacheForTests();
  const missBatch = await Promise.all(Array.from({ length: 8 }, () => getGalleryImage('43')));
  assert.equal(mock.imageCalls, 1, 'concurrent metadata cache misses must coalesce into 1 DB query');
  for (const item of missBatch) assert.equal(item.style, '海报版');

  // Non-existent item returns null and is not negative-cached.
  assert.equal(await getGalleryImage('999999'), null);
  assert.equal(await getGalleryImage('999999'), null);
  assert.equal(mock.imageCalls, 3, 'null results must not be cached');
});

test('saveGalleryItem and deleteGalleryItem invalidate page and metadata caches without breaking forbidden checks', async (t) => {
  t.after(() => {
    setGalleryClientForTests(null);
    galleryThumbnails.invalidate(900);
  });
  const tinyPng = await sharp({ create: { width: 16, height: 16, channels: 3, background: '#993366' } }).png().toBuffer();
  const mock = createGalleryMockClient({
    initialRows: [
      { id: 501, image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/501-full.webp', style: '影画版' },
    ],
  });
  setGalleryClientForTests(mock.client);

  assert.equal((await listGalleryPage({ limit: '20', offset: '0' })).rows.length, 1);
  assert.equal(mock.listCalls, 1);

  // Save invalidates cached page so next listGalleryPage queries DB and sees the new row.
  const saved = await saveGalleryItem({ ...input, imageBase64: tinyPng.toString('base64') });
  assert.equal((await listGalleryPage({ limit: '20', offset: '0' })).rows.length, 2);
  assert.equal(mock.listCalls, 2);

  // Forbidden delete must NOT invalidate cached page or metadata.
  assert.deepEqual(await deleteGalleryItem({ id: saved.id, deleteToken: 'wrong-gallery-delete-token' }), { ok: false, reason: 'forbidden' });
  await listGalleryPage({ limit: '20', offset: '0' });
  assert.equal(mock.listCalls, 2, 'failed forbidden delete must not bust page cache');
  assert.ok(await getGalleryImage(saved.id));
  assert.equal(mock.imageCalls, 0, 'failed forbidden delete must not bust metadata cache');

  // Authorized delete invalidates BOTH page cache and metadata cache.
  assert.deepEqual(await deleteGalleryItem({ id: saved.id, deleteToken: input.deleteToken }), { ok: true });
  assert.equal((await listGalleryPage({ limit: '20', offset: '0' })).rows.length, 1);
  assert.equal(mock.listCalls, 3, 'successful delete must invalidate page cache');
  assert.equal(await getGalleryImage(saved.id), null);
  assert.equal(mock.imageCalls, 1, 'successful delete must invalidate metadata cache for deleted ID');
});

test('cacheEpoch prevents slow in-flight gallery list and metadata reads from repopulating stale data after mutation', async (t) => {
  t.after(() => setGalleryClientForTests(null));
  let releaseSlowList;
  let releaseSlowImage;
  const slowListGate = new Promise((resolve) => { releaseSlowList = resolve; });
  const slowImageGate = new Promise((resolve) => { releaseSlowImage = resolve; });
  let listStarted;
  let imageStarted;
  const listStartedPromise = new Promise((resolve) => { listStarted = resolve; });
  const imageStartedPromise = new Promise((resolve) => { imageStarted = resolve; });

  const mock = createGalleryMockClient({
    initialRows: [
      { id: 601, image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/601-full.webp', style: '影画版' },
    ],
    async onList({ start, end, rows, listCalls }) {
      const snapshot = rows.slice(start, end + 1);
      if (listCalls === 1) {
        listStarted();
        await slowListGate;
      }
      return { data: snapshot, count: snapshot.length, error: null };
    },
    async onImageLookup({ id, rows, imageCalls }) {
      const found = rows.find((item) => String(item.id) === String(id));
      const snapshot = found ? { image_url: found.image_url, style: found.style } : null;
      if (imageCalls === 1) {
        imageStarted();
        await slowImageGate;
      }
      return { data: snapshot, error: null };
    },
  });
  setGalleryClientForTests(mock.client);

  // Start slow list and slow metadata read BEFORE delete.
  const slowListPromise = listGalleryPage({ limit: '20', offset: '0' });
  const slowImagePromise = getGalleryImage(601);
  await Promise.all([listStartedPromise, imageStartedPromise]);

  // Delete succeeds while both slow reads are still in-flight.
  assert.deepEqual(await deleteGalleryItem({ id: 601, deleteToken: input.deleteToken }), { ok: true });

  // Now let the slow pre-delete reads finish.
  releaseSlowList();
  releaseSlowImage();
  await Promise.all([slowListPromise, slowImagePromise]);

  // Neither page cache nor metadata cache may be repopulated with deleted item 601.
  const freshPage = await listGalleryPage({ limit: '20', offset: '0' });
  assert.equal(freshPage.rows.length, 0);
  assert.equal(mock.listCalls, 2, 'stale in-flight list read must not populate page cache');

  const freshMeta = await getGalleryImage(601);
  assert.equal(freshMeta, null);
  assert.equal(mock.imageCalls, 2, 'stale in-flight metadata read must not populate metadata cache');
});

test('gallery page cache evicts oldest entries at maxEntries (64) and retries rejected DB queries', async (t) => {
  t.after(() => setGalleryClientForTests(null));
  let shouldFail = false;
  const mock = createGalleryMockClient({
    initialRows: Array.from({ length: 10 }, (_, i) => ({
      id: i + 1,
      image_url: `https://storage.example/storage/v1/object/public/gallery-images/gallery/${i + 1}-full.webp`,
      style: '影画版',
    })),
    async onList({ start, end, rows }) {
      if (shouldFail) return { data: null, error: { message: 'transient DB outage' } };
      return { data: rows.slice(start, end + 1), count: rows.length, error: null };
    },
  });
  setGalleryClientForTests(mock.client);

  // Fill 64 distinct pages (offsets 0..63), then insert offset 64 -> evicts offset 0.
  for (let offset = 0; offset < 64; offset += 1) {
    await listGalleryPage({ limit: '10', offset: String(offset) });
  }
  assert.equal(mock.listCalls, 64);
  // Offset 1 is still cached.
  await listGalleryPage({ limit: '10', offset: '1' });
  assert.equal(mock.listCalls, 64);
  // Adding a 65th distinct entry evicts the least-recently-used entry (offset 0).
  await listGalleryPage({ limit: '10', offset: '64' });
  assert.equal(mock.listCalls, 65);
  await listGalleryPage({ limit: '10', offset: '0' });
  assert.equal(mock.listCalls, 66, 'oldest entry (offset 0) must be evicted at maxEntries cap');

  // Rejected DB queries must never be cached and must succeed on retry.
  resetGalleryCacheForTests();
  shouldFail = true;
  await assert.rejects(listGalleryPage({ limit: '10', offset: '0' }), GalleryStorageError);
  shouldFail = false;
  const recovered = await listGalleryPage({ limit: '10', offset: '0' });
  assert.equal(recovered.rows.length, 10);
  assert.equal(mock.listCalls, 68, 'rejected query must not be cached and must retry cleanly');
});

test('explicit injected client bypasses default-client gallery page cache', async (t) => {
  t.after(() => setGalleryClientForTests(null));
  const defaultMock = createGalleryMockClient({
    initialRows: [{ id: 1, image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/1-full.webp', style: '影画版' }],
  });
  const injectedMock = createGalleryMockClient({
    initialRows: [{ id: 2, image_url: 'https://storage.example/storage/v1/object/public/gallery-images/gallery/2-full.webp', style: '海报版' }],
  });
  setGalleryClientForTests(defaultMock.client);

  // Warm default cache.
  assert.equal((await listGalleryPage({ limit: '10', offset: '0' })).rows[0].id, 1);
  assert.equal(defaultMock.listCalls, 1);

  // Injected client calls bypass cache completely on every call.
  assert.equal((await listGalleryPage({ limit: '10', offset: '0' }, injectedMock.client)).rows[0].id, 2);
  assert.equal((await listGalleryPage({ limit: '10', offset: '0' }, injectedMock.client)).rows[0].id, 2);
  assert.equal(injectedMock.listCalls, 2, 'injected client must bypass page cache');

  // Default cache remains intact and unaffected.
  assert.equal((await listGalleryPage({ limit: '10', offset: '0' })).rows[0].id, 1);
  assert.equal(defaultMock.listCalls, 1);
});
