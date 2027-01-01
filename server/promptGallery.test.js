import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import sharp from 'sharp';
import { PROMPT_GALLERY_CATEGORIES, PromptGalleryError, savePrompt, setPromptGalleryClientForTests, validatePromptInput } from './promptGallery.js';

const valid = {
  title: '霓虹雨夜',
  prompt: 'Create a neon-lit rainy street portrait.',
  category: '场景',
  deleteToken: 'a'.repeat(48),
  files: [],
};

test('prompt input accepts fixed categories and up to three supported images', () => {
  assert.deepEqual(PROMPT_GALLERY_CATEGORIES, ['场景', '角色', '风格', '构图', '其他']);
  assert.doesNotThrow(() => validatePromptInput({ ...valid, files: Array.from({ length: 3 }, () => ({ mimetype: 'image/webp', size: 10, buffer: Buffer.from('x') })) }));
});

test('prompt input rejects missing and overlong titles or prompts', () => {
  for (const input of [
    { ...valid, title: ' ' },
    { ...valid, title: '题'.repeat(81) },
    { ...valid, prompt: ' ' },
    { ...valid, prompt: '字'.repeat(2001) },
  ]) assert.throws(() => validatePromptInput(input), PromptGalleryError);
});

test('prompt input rejects unknown categories, weak delete tokens, too many or unsupported images', () => {
  const tooMany = Array.from({ length: 4 }, () => ({ mimetype: 'image/png', size: 1, buffer: Buffer.from('x') }));
  for (const input of [
    { ...valid, category: '热门' },
    { ...valid, deleteToken: 'short' },
    { ...valid, files: tooMany },
    { ...valid, files: [{ mimetype: 'image/svg+xml', size: 1, buffer: Buffer.from('<svg/>') }] },
    { ...valid, files: [{ mimetype: 'image/png', size: 10 * 1024 * 1024 + 1, buffer: Buffer.from('x') }] },
  ]) assert.throws(() => validatePromptInput(input), PromptGalleryError);
});

async function makeColorPng(background) {
  const buffer = await sharp({ create: { width: 16, height: 16, channels: 3, background } }).png().toBuffer();
  return { mimetype: 'image/png', size: buffer.length, buffer };
}

test('savePrompt encodes and uploads up to three images concurrently while preserving input URL order', async (t) => {
  t.after(() => setPromptGalleryClientForTests(null));
  const files = await Promise.all([
    makeColorPng({ r: 240, g: 30, b: 30 }),
    makeColorPng({ r: 30, g: 220, b: 40 }),
    makeColorPng({ r: 30, g: 50, b: 240 }),
  ]);
  const delays = [90, 50, 70]; // Intentionally finish out of order (sum = 210ms, max = 90ms).
  const uploaded = [];
  let inFlight = 0;
  let maxInFlight = 0;
  let firstStart = Infinity;
  let lastEnd = 0;
  let insertedRow;

  const bucket = {
    async upload(path, bytes, options) {
      const idx = uploaded.length;
      uploaded.push({ path, bytes, options });
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      firstStart = Math.min(firstStart, performance.now());
      await new Promise((resolve) => setTimeout(resolve, delays[idx]));
      lastEnd = Math.max(lastEnd, performance.now());
      inFlight -= 1;
      return { error: null };
    },
    getPublicUrl: (path) => ({ data: { publicUrl: 'https://storage.example/storage/v1/object/public/gallery-images/' + path } }),
    async remove() { return { error: null }; },
  };
  setPromptGalleryClientForTests({
    storage: { from: () => bucket },
    from: () => ({
      insert(row) {
        insertedRow = { ...row, id: 'prompt-1', created_at: '' };
        return { select: () => ({ single: async () => ({ data: insertedRow, error: null }) }) };
      },
    }),
  });

  const row = await savePrompt({ ...valid, files });
  const uploadSpan = lastEnd - firstStart;
  assert.equal(uploaded.length, 3);
  assert.equal(maxInFlight, 3, 'all 3 reference image uploads must overlap concurrently');
  assert.ok(uploadSpan < 180, `expected concurrent upload span < 180ms (sequential sum 210ms), got ${uploadSpan.toFixed(1)}ms`);
  assert.deepEqual(
    row.reference_image_urls,
    uploaded.map(({ path }) => 'https://storage.example/storage/v1/object/public/gallery-images/' + path),
    'reference_image_urls must preserve input files order even when uploads settle out of order',
  );
  // Confirm each uploaded buffer is WebP and matches its corresponding RGB color.
  const expectedPrimaryChannel = [0, 1, 2];
  for (let i = 0; i < 3; i++) {
    const meta = await sharp(uploaded[i].bytes).metadata();
    assert.equal(meta.format, 'webp');
    const { data } = await sharp(uploaded[i].bytes).removeAlpha().raw().toBuffer({ resolveWithObject: true });
    assert.ok(data[expectedPrimaryChannel[i]] > 180, `image ${i} should retain its input color in position ${i}`);
  }
});

test('savePrompt validates and encodes all files before starting any storage upload', async (t) => {
  t.after(() => setPromptGalleryClientForTests(null));
  const goodFile = await makeColorPng('#2266cc');
  const corruptFile = { mimetype: 'image/png', size: 16, buffer: Buffer.from('<svg>not-png</svg>') };
  let uploadCalls = 0;
  let removeCalls = 0;
  let insertCalls = 0;

  setPromptGalleryClientForTests({
    storage: {
      from: () => ({
        async upload() { uploadCalls += 1; return { error: null }; },
        getPublicUrl: (path) => ({ data: { publicUrl: path } }),
        async remove() { removeCalls += 1; return { error: null }; },
      }),
    },
    from: () => ({
      insert() { insertCalls += 1; throw new Error('DB insert must not run on invalid image'); },
    }),
  });

  await assert.rejects(
    savePrompt({ ...valid, files: [goodFile, corruptFile, goodFile] }),
    (error) => error instanceof PromptGalleryError && /图片数据无效/.test(error.message),
  );
  assert.equal(uploadCalls, 0, 'no storage upload should start when any file is invalid');
  assert.equal(removeCalls, 0, 'no storage cleanup should run when no upload was attempted');
  assert.equal(insertCalls, 0);
});

test('savePrompt waits for slower in-flight uploads to settle before rolling back all attempted paths', async (t) => {
  t.after(() => setPromptGalleryClientForTests(null));
  const files = await Promise.all([
    makeColorPng('#cc2222'),
    makeColorPng('#22cc22'),
    makeColorPng('#2222cc'),
  ]);

  for (const mode of ['error', 'reject']) {
    const uploaded = [];
    const removed = [];
    const events = [];
    const settled = [false, false, false];
    let slowUploadsSettledBeforeRemove = false;
    let insertCalls = 0;

    const bucket = {
      async upload(path) {
        const idx = uploaded.length;
        uploaded.push(path);
        if (idx === 1) {
          await new Promise((resolve) => setTimeout(resolve, 5));
          settled[1] = true;
          events.push('upload1-failed');
          if (mode === 'reject') throw new Error('network timeout');
          return { error: { message: 'storage unavailable' } };
        }
        await new Promise((resolve) => setTimeout(resolve, idx === 0 ? 60 : 40));
        settled[idx] = true;
        events.push(`upload${idx}-settled`);
        return { error: null };
      },
      getPublicUrl: (path) => ({ data: { publicUrl: 'https://storage.example/storage/v1/object/public/gallery-images/' + path } }),
      async remove(paths) {
        slowUploadsSettledBeforeRemove = settled[0] && settled[2];
        events.push('remove');
        removed.push(paths);
        return { error: null };
      },
    };
    setPromptGalleryClientForTests({
      storage: { from: () => bucket },
      from: () => ({ insert() { insertCalls += 1; throw new Error('DB insert must not run on upload failure'); } }),
    });

    await assert.rejects(
      savePrompt({ ...valid, files }),
      (error) => error instanceof PromptGalleryError && /提示词图片上传失败/.test(error.message),
    );
    assert.equal(insertCalls, 0);
    assert.equal(slowUploadsSettledBeforeRemove, true, `mode=${mode}: remove must wait until slower uploads settle`);
    assert.equal(events[0], 'upload1-failed');
    assert.equal(events[events.length - 1], 'remove');
    assert.deepEqual(removed, [uploaded], 'all attempted paths must be removed cleanly');
  }
});

test('savePrompt rolls back all uploaded images when DB insert fails', async (t) => {
  t.after(() => setPromptGalleryClientForTests(null));
  const files = await Promise.all([makeColorPng('#111111'), makeColorPng('#eeeeee')]);
  const uploaded = [];
  const removed = [];

  const bucket = {
    async upload(path) { uploaded.push(path); return { error: null }; },
    getPublicUrl: (path) => ({ data: { publicUrl: 'https://storage.example/storage/v1/object/public/gallery-images/' + path } }),
    async remove(paths) { removed.push(paths); return { error: null }; },
  };
  setPromptGalleryClientForTests({
    storage: { from: () => bucket },
    from: () => ({
      insert: () => ({
        select: () => ({ single: async () => ({ data: null, error: { message: 'DB unavailable' } }) }),
      }),
    }),
  });

  await assert.rejects(
    savePrompt({ ...valid, files }),
    (error) => error instanceof PromptGalleryError && /提示词保存失败/.test(error.message),
  );
  assert.equal(uploaded.length, 2);
  assert.deepEqual(removed, [uploaded]);
});
