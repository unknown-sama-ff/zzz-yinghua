import assert from 'node:assert/strict';
import test from 'node:test';
import sharp from 'sharp';
import { loadFrontend } from './loadFrontend.js';
const { saveGalleryImage, GALLERY_SAVED_EVENT } = await loadFrontend(`
  export { saveGalleryImage } from './src/lib/gallerySave';
  export { GALLERY_SAVED_EVENT } from './src/lib/galleryClient';
`);

test('gallery uploads preserve GIF and animated WebP bytes for server compression, including remote images', async () => {
  const original = { fetch: globalThis.fetch, FileReader: globalThis.FileReader,
    window: globalThis.window, localStorage: globalThis.localStorage, document: globalThis.document };
  const gif = 'R0lGODlhAgABAIAAAExpcf8AACH/C05FVFNDQVBFMi4wAwEAAAAh+QQFBAAAACwAAAAAAgABAAACAkwKACH5BAUJAAAALAAAAAACAAEAgExpcQAA/wICTAoAOw==';
  const webp = await sharp(Buffer.from(gif, 'base64'), { animated: true }).webp({ lossless: true }).toBuffer();
  let uploads = 0;
  const stored = new Map();
  const dispatched = [];
  globalThis.FileReader = class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then((bytes) => { this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString('base64')}`; this.onload(); });
    }
  };
  globalThis.document = { createElement: () => assert.fail('animations must not enter a flattening canvas path') };
  globalThis.window = {
    dispatchEvent(event) {
      // Delete token must already be persisted before listeners re-render on GALLERY_SAVED_EVENT.
      const tokens = JSON.parse(stored.get('yinghua_gallery_tokens') || '{}');
      dispatched.push({ type: event.type, detail: event.detail, hasToken: Boolean(tokens[String(event.detail?.id)]) });
    },
  };
  globalThis.localStorage = {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, String(value)),
  };
  globalThis.fetch = async (url, init) => {
    if (url === 'https://cdn.invalid/animation') return new Response(Buffer.from(gif, 'base64'), { headers: { 'Content-Type': 'image/gif' } });
    if (url === 'https://cdn.invalid/optimized-animation') return new Response(webp, { headers: { 'Content-Type': 'image/webp' } });
    assert.equal(url, '/api/gallery');
    const body = JSON.parse(init.body); uploads++;
    assert.equal(body.mime, uploads <= 2 ? 'image/gif' : 'image/webp');
    assert.equal(body.imageBase64, uploads <= 2 ? gif : webp.toString('base64'));
    return new Response(JSON.stringify({ ok: true, row: { id: uploads, image_url: `https://cdn.invalid/full-${uploads}.gif`, style: body.style, character_name: body.characterName, prompt: body.prompt, provider: body.provider, created_at: '2026-01-01T00:00:00Z' } }));
  };
  try {
    const metadata = { style: '自由创作', characterName: 'cat', prompt: 'wave, seamless loop', provider: 'gpt-image' };
    const first = await saveGalleryImage('data:image/gif;base64,' + gif, metadata);
    await saveGalleryImage('https://cdn.invalid/animation', metadata);
    await saveGalleryImage('data:image/webp;base64,' + webp.toString('base64'), metadata);
    await saveGalleryImage('https://cdn.invalid/optimized-animation', metadata);
    assert.equal(uploads, 4);
    assert.equal(dispatched.length, 4);
    assert.equal(dispatched[0].type, GALLERY_SAVED_EVENT);
    assert.deepEqual(dispatched[0].detail, first);
    assert.ok(dispatched.every((entry) => entry.type === GALLERY_SAVED_EVENT && entry.hasToken));
  } finally {
    for (const [key, value] of Object.entries(original)) { if (value === undefined) delete globalThis[key]; else globalThis[key] = value; }
  }
});
