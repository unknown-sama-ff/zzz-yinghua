import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { randomFillSync } from 'node:crypto';
import { createGalleryThumbnailService, encodeGalleryThumbnail, galleryThumbnailPath } from './galleryThumbnails.js';

const source = await sharp(randomFillSync(Buffer.alloc(1600 * 1000 * 3)), { raw: { width: 1600, height: 1000, channels: 3 } }).jpeg({ quality: 90 }).toBuffer();
const thumbnail = await encodeGalleryThumbnail(source);

test('640px WebP thumbnails preserve aspect ratio and substantially reduce encoded bytes', async () => {
  const meta = await sharp(thumbnail).metadata();
  assert.equal(meta.format, 'webp'); assert.equal(meta.width, 640); assert.equal(meta.height, 400);
  assert.ok(thumbnail.length < source.length * .2);
  const small = await sharp({ create: { width: 30, height: 80, channels: 4, background: '#a050f080' } }).png().toBuffer();
  const tiny = await sharp(await encodeGalleryThumbnail(small)).metadata();
  assert.equal(tiny.width, 30); assert.equal(tiny.height, 80); assert.equal(tiny.hasAlpha, true);
});

test('legacy thumbnails dedupe concurrent work, reuse list metadata and expire predictably', async () => {
  let lookups = 0, downloads = 0, time = 0;
  const service = createGalleryThumbnailService({ lookupImage: async () => { lookups++; return { image_url: 'https://images.example/old.webp' }; }, loadImage: async () => { downloads++; return source; }, now: () => time, ttlMs: 100 });
  service.remember([{ id: 1, image_url: 'https://images.example/old.webp' }]);
  const results = await Promise.all([service.get(1), service.get('1')]);
  assert.deepEqual(results[0], results[1]); assert.equal(downloads, 1); assert.equal(lookups, 0);
  await service.get(1); assert.equal(downloads, 1);
  time = 100; await service.get(1); assert.equal(downloads, 2);
  await assert.rejects(service.get('../etc'), (error) => error.status === 400);
});

test('new images prefer the persisted thumbnail and missing derivatives fall back to legacy conversion', async () => {
  const urls = [];
  const service = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'https://images.example/gallery/123-full.webp' }), loadImage: async (url) => { urls.push(url); return thumbnail; } });
  assert.equal(await service.get(2), thumbnail); assert.deepEqual(urls, ['https://images.example/gallery/123-thumb.webp']);
  const fallback = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'https://images.example/gallery/123-full.webp' }), loadImage: async (url) => { if (url.endsWith('-thumb.webp')) throw new Error('404'); return source; } });
  assert.equal((await sharp(await fallback.get(2)).metadata()).width, 640);
  assert.equal(galleryThumbnailPath('gallery/legacy.webp'), null);
});

test('GIF thumbnails use the first frame and stored GIF derivatives remain static WebP', async () => {
  const gif = Buffer.from('R0lGODlhAgABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFBAAAACwAAAAAAgABAAACAkwKACH5BAUJAAAALAAAAAACAAEAgExpcQAA/wICTAoAOw==', 'base64');
  const preview = await encodeGalleryThumbnail(gif);
  const meta = await sharp(preview).metadata();
  assert.equal(meta.format, 'webp'); assert.equal(meta.pages || 1, 1);
  assert.equal(meta.width, 2); assert.equal(meta.height, 1);
  const { data } = await sharp(preview).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.ok(data[0] > 240 && data[2] < 20);
  assert.equal(galleryThumbnailPath('gallery/123-full.gif'), 'gallery/123-thumb.webp');
  const urls = [];
  const persisted = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'https://images.example/gallery/123-full.gif' }), loadImage: async (url) => { urls.push(url); return preview; } });
  assert.deepEqual(await persisted.get(4), preview);
  assert.deepEqual(urls, ['https://images.example/gallery/123-thumb.webp']);
  const fallback = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'https://images.example/gallery/123-full.gif' }), loadImage: async (url) => { if (url.endsWith('-thumb.webp')) throw new Error('404'); return gif; } });
  assert.deepEqual(await fallback.get(5), preview);
  const animatedWebp = await sharp(gif, { animated: true }).webp().toBuffer();
  const unsafeDerivative = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'https://images.example/gallery/123-full.gif' }), loadImage: async (url) => url.endsWith('-thumb.webp') ? animatedWebp : gif });
  assert.deepEqual(await unsafeDerivative.get(6), preview, 'an animated stored derivative is regenerated as a static thumbnail');
});

test('thumbnail cache eviction and failed builds remain retryable; deletion invalidates pending cache writes', async () => {
  let downloads = 0;
  const service = createGalleryThumbnailService({ maxBytes: thumbnail.length + 1, lookupImage: async (id) => ({ image_url: 'https://images.example/' + id + '-full.webp' }), loadImage: async () => { downloads++; return thumbnail; } });
  await service.get(1); await service.get(2); await service.get(1); assert.equal(downloads, 3);
  let fail = true;
  const retry = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'https://images.example/old.webp' }), loadImage: async () => { if (fail) throw new Error('network'); return source; } });
  await assert.rejects(retry.get(1), /network/); fail = false; await retry.get(1);
  let release, calls = 0;
  const race = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'https://images.example/old.webp' }), loadImage: async () => { calls++; if (calls === 1) await new Promise((resolve) => { release = resolve; }); return source; } });
  const pending = race.get(3); while (!release) await new Promise((resolve) => setImmediate(resolve));
  race.invalidate(3); release(); await pending; await race.get(3); assert.equal(calls, 2, 'deleted content must not repopulate the cache');
});

test('at most two image reads/transforms run together and invalid/missing images are rejected', async () => {
  let active = 0, maximum = 0;
  const service = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'https://images.example/old.webp' }), loadImage: async () => { active++; maximum = Math.max(maximum, active); await new Promise((resolve) => setTimeout(resolve, 5)); active--; return source; } });
  await Promise.all([1, 2, 3, 4].map((id) => service.get(id))); assert.equal(maximum, 2);
  const missing = createGalleryThumbnailService({ lookupImage: async () => null }); await assert.rejects(missing.get(1), (error) => error.status === 404);
  const privateUrl = createGalleryThumbnailService({ lookupImage: async () => ({ image_url: 'http://127.0.0.1/private.png' }) });
  await assert.rejects(privateUrl.get(1), (error) => error.code === 'SSRF_BLOCKED');
  await assert.rejects(encodeGalleryThumbnail(Buffer.from('<svg>not a raster</svg>')), (error) => error.status === 422);
});

test('remember retains all 1,000 newest-first rows without DB fallback for newest page-0 or older puzzle items', async () => {
  const tinyThumb = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#ff8800' } }).webp().toBuffer();
  let lookups = 0;
  const rows = Array.from({ length: 1000 }, (_, i) => ({
    id: 1000 - i,
    image_url: `https://images.example/gallery/${1000 - i}-full.webp`,
  }));
  const service = createGalleryThumbnailService({
    lookupImage: async (id) => {
      lookups++;
      return { image_url: `https://images.example/gallery/${id}-full.webp` };
    },
    loadImage: async () => tinyThumb,
  });
  service.remember(rows);
  for (const row of rows) {
    assert.equal(await service.get(row.id), tinyThumb);
  }
  assert.equal(lookups, 0);
});

test('remember evicts oldest rows first when exceeding maxMetadataEntries and preserves URL-change invalidation', async () => {
  const tinyThumb = await sharp({ create: { width: 4, height: 4, channels: 3, background: '#00aaff' } }).webp().toBuffer();
  const lookedUp = [];
  const rows = Array.from({ length: 8 }, (_, i) => ({
    id: 108 - i,
    image_url: `https://images.example/gallery/${108 - i}-full.webp`,
  }));
  const service = createGalleryThumbnailService({
    maxMetadataEntries: 5,
    lookupImage: async (id) => {
      lookedUp.push(id);
      return { image_url: `https://images.example/gallery/${id}-full.webp` };
    },
    loadImage: async () => tinyThumb,
  });
  service.remember([
    { id: '../bad', image_url: 'https://images.example/bad-full.webp' },
    { id: 999, image_url: 'https://images.example/' + 'a'.repeat(4096) },
    ...rows,
  ]);
  for (const row of rows.slice(0, 5)) {
    await service.get(row.id);
  }
  assert.deepEqual(lookedUp, []);
  for (const row of rows.slice(5)) {
    await service.get(row.id);
  }
  assert.deepEqual(lookedUp, [103, 102, 101]);

  // Default 2048 cap retains newest 2048 rows and evicts only rows beyond 2048.
  const defaultLookups = [];
  const manyRows = Array.from({ length: 2050 }, (_, i) => ({
    id: 2050 - i,
    image_url: `https://images.example/gallery/${2050 - i}-full.webp`,
  }));
  const defaultService = createGalleryThumbnailService({
    lookupImage: async (id) => {
      defaultLookups.push(id);
      return { image_url: `https://images.example/gallery/${id}-full.webp` };
    },
    loadImage: async () => tinyThumb,
  });
  defaultService.remember(manyRows);
  await defaultService.get(manyRows[0].id);
  await defaultService.get(manyRows[2047].id);
  assert.deepEqual(defaultLookups, []);
  await defaultService.get(manyRows[2048].id);
  await defaultService.get(manyRows[2049].id);
  assert.deepEqual(defaultLookups, [2, 1]);

  // Changing image_url for a remembered row invalidates its cached thumbnail buffer.
  let downloads = 0;
  const updating = createGalleryThumbnailService({
    maxMetadataEntries: 5,
    lookupImage: async () => { throw new Error('unexpected DB lookup'); },
    loadImage: async () => { downloads++; return tinyThumb; },
  });
  updating.remember([{ id: 108, image_url: 'https://images.example/gallery/108-v1-full.webp' }]);
  await updating.get(108);
  assert.equal(downloads, 1);
  updating.remember([{ id: 108, image_url: 'https://images.example/gallery/108-v2-full.webp' }]);
  await updating.get(108);
  assert.equal(downloads, 2);
});
