import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import sharp from 'sharp';
import {
  PROMPT_GALLERY_CATEGORIES,
  PromptGalleryError,
  deletePrompt,
  listPrompts,
  savePrompt,
  setPromptGalleryClientForTests,
  validatePromptInput,
} from './promptGallery.js';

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

function createPromptMockClient({
  initialRows = [],
  onList,
  deleteToken = valid.deleteToken,
} = {}) {
  let rows = initialRows.map((row) => ({ ...row, reference_image_urls: [...(row.reference_image_urls || [])] }));
  let listCalls = 0;
  let nextId = 100;
  const tokenHash = crypto.createHash('sha256').update(deleteToken).digest('hex');

  const bucket = {
    async upload() { return { error: null }; },
    getPublicUrl: (path) => ({ data: { publicUrl: 'https://storage.example/storage/v1/object/public/gallery-images/' + path } }),
    async remove() { return { error: null }; },
  };

  const client = {
    storage: { from: () => bucket },
    from(table) {
      assert.equal(table, 'prompt_gallery');
      return {
        select(fields) {
          if (fields === 'id, reference_image_urls, delete_token_hash') {
            return {
              eq(_col, id) {
                return {
                  async maybeSingle() {
                    const found = rows.find((item) => item.id === id);
                    return {
                      data: found ? { id: found.id, reference_image_urls: found.reference_image_urls || [], delete_token_hash: found.delete_token_hash || tokenHash } : null,
                      error: null,
                    };
                  },
                };
              },
            };
          }
          const state = { start: 0, end: 23, orFilter: null, category: null };
          const queryBuilder = {
            order() { return queryBuilder; },
            range(start, end) { state.start = start; state.end = end; return queryBuilder; },
            or(filter) { state.orFilter = filter; return queryBuilder; },
            eq(_col, value) { state.category = value; return queryBuilder; },
            then(resolve, reject) {
              listCalls += 1;
              const run = onList
                ? Promise.resolve(onList({ ...state, rows, listCalls }))
                : Promise.resolve({
                  data: rows.filter((r) => (!state.category || r.category === state.category)).slice(state.start, state.end + 1),
                  error: null,
                });
              return run.then(resolve, reject);
            },
          };
          return queryBuilder;
        },
        insert(row) {
          const saved = { ...row, id: `prompt-saved-${nextId++}`, created_at: new Date().toISOString() };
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
              rows = rows.filter((item) => item.id !== id);
              return { data: null, error: null };
            },
          };
        },
      };
    },
  };

  return {
    client,
    get listCalls() { return listCalls; },
  };
}

test('listPrompts caches repeated reads, canonicalizes query/category keys, coalesces concurrent reads, and clones rows safely', async (t) => {
  t.after(() => setPromptGalleryClientForTests(null));
  t.mock.timers.enable({ apis: ['Date'] });
  const mock = createPromptMockClient({
    initialRows: [
      {
        id: 'prompt-0001',
        created_at: '2026-01-01T00:00:00Z',
        title: '霓虹雨夜',
        prompt: 'Neon rainy street',
        category: '场景',
        reference_image_urls: ['https://storage.example/storage/v1/object/public/gallery-images/prompt-gallery/p1.webp'],
      },
    ],
    async onList({ rows }) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      return { data: rows, error: null };
    },
  });
  setPromptGalleryClientForTests(mock.client);

  // 10 simultaneous requests with equivalent canonicalized query/category coalesce into 1 DB query.
  const batch = await Promise.all([
    listPrompts({ limit: 24, offset: 0, query: 'Neon 雨夜', category: '场景' }),
    listPrompts({ limit: '24', offset: '0', query: '  Ｎｅｏｎ!!!   雨夜  ', category: '场景' }),
    ...Array.from({ length: 8 }, () => listPrompts({ limit: 24, offset: 0, query: 'Neon   雨夜?', category: '场景' })),
  ]);
  assert.equal(mock.listCalls, 1, 'equivalent canonicalized queries must coalesce into 1 DB query');

  // Mutating returned rows or nested reference_image_urls must not corrupt cache.
  batch[0][0].title = 'MUTATED';
  batch[0][0].reference_image_urls.push('https://evil.example/x.webp');
  const cached = await listPrompts({ limit: 24, offset: 0, query: 'Neon 雨夜', category: '场景' });
  assert.equal(mock.listCalls, 1);
  assert.equal(cached[0].title, '霓虹雨夜');
  assert.equal(cached[0].reference_image_urls.length, 1);

  // Unknown category canonicalizes to '' (same cache key as omitted category).
  await listPrompts({ limit: 24, offset: 0, query: '!!!', category: '未知分类' });
  assert.equal(mock.listCalls, 2);
  await listPrompts({ limit: 24, offset: 0, query: '', category: '' });
  assert.equal(mock.listCalls, 2, 'punctuation-only query and invalid category must share canonical empty key');

  // TTL expiry after 30s requeries DB.
  t.mock.timers.tick(30_001);
  await listPrompts({ limit: 24, offset: 0, query: '', category: '' });
  assert.equal(mock.listCalls, 3, 'prompt cache must expire after 30s TTL');
});

test('savePrompt and deletePrompt invalidate prompt read cache while forbidden delete preserves cache', async (t) => {
  t.after(() => setPromptGalleryClientForTests(null));
  const mock = createPromptMockClient({
    initialRows: [
      { id: 'prompt-existing-1', created_at: '2026-01-01T00:00:00Z', title: '初始', prompt: 'init', category: '场景', reference_image_urls: [] },
    ],
  });
  setPromptGalleryClientForTests(mock.client);

  assert.equal((await listPrompts({ limit: 24, offset: 0 })).length, 1);
  assert.equal(mock.listCalls, 1);

  // savePrompt invalidates cached pages.
  const saved = await savePrompt({ ...valid, files: [] });
  assert.equal((await listPrompts({ limit: 24, offset: 0 })).length, 2);
  assert.equal(mock.listCalls, 2);

  // Forbidden delete does NOT bust cache.
  assert.deepEqual(await deletePrompt({ id: saved.id, deleteToken: 'b'.repeat(48) }), { ok: false, reason: 'forbidden' });
  await listPrompts({ limit: 24, offset: 0 });
  assert.equal(mock.listCalls, 2, 'forbidden delete must not invalidate prompt page cache');

  // Authorized delete invalidates cache.
  assert.deepEqual(await deletePrompt({ id: saved.id, deleteToken: valid.deleteToken }), { ok: true });
  assert.equal((await listPrompts({ limit: 24, offset: 0 })).length, 1);
  assert.equal(mock.listCalls, 3, 'successful delete must invalidate prompt page cache');
});

test('cacheEpoch prevents slow in-flight listPrompts from repopulating stale data after savePrompt/deletePrompt', async (t) => {
  t.after(() => setPromptGalleryClientForTests(null));
  let releaseSlowRead;
  const slowReadGate = new Promise((resolve) => { releaseSlowRead = resolve; });
  let readStarted;
  const readStartedPromise = new Promise((resolve) => { readStarted = resolve; });

  const mock = createPromptMockClient({
    initialRows: [
      { id: 'prompt-race-0001', created_at: '2026-01-01T00:00:00Z', title: '旧提示词', prompt: 'old', category: '场景', reference_image_urls: [] },
    ],
    async onList({ rows, listCalls }) {
      const snapshot = rows.map((r) => ({ ...r }));
      if (listCalls === 1) {
        readStarted();
        await slowReadGate;
      }
      return { data: snapshot, error: null };
    },
  });
  setPromptGalleryClientForTests(mock.client);

  const slowReadPromise = listPrompts({ limit: 24, offset: 0 });
  await readStartedPromise;

  // Delete succeeds while the initial read is still in-flight.
  assert.deepEqual(await deletePrompt({ id: 'prompt-race-0001', deleteToken: valid.deleteToken }), { ok: true });

  releaseSlowRead();
  await slowReadPromise;

  // Next read must query DB instead of serving stale repopulated data.
  const fresh = await listPrompts({ limit: 24, offset: 0 });
  assert.equal(fresh.length, 0);
  assert.equal(mock.listCalls, 2, 'stale in-flight listPrompts must not repopulate cache');
});

test('listPrompts enforces maxEntries (64) eviction cap, retries rejected DB queries, and resets cleanly on client swap', async (t) => {
  t.after(() => setPromptGalleryClientForTests(null));
  let shouldFail = false;
  const mock = createPromptMockClient({
    initialRows: [
      { id: 'prompt-cap-0001', created_at: '2026-01-01T00:00:00Z', title: '测试', prompt: 'test', category: '场景', reference_image_urls: [] },
    ],
    async onList({ rows }) {
      if (shouldFail) return { data: null, error: { message: 'db timeout' } };
      return { data: rows, error: null };
    },
  });
  setPromptGalleryClientForTests(mock.client);

  // Fill 64 distinct cache keys, then add 65th -> evicts oldest key ('q0').
  for (let i = 0; i < 64; i += 1) {
    await listPrompts({ limit: 24, offset: 0, query: `q${i}` });
  }
  assert.equal(mock.listCalls, 64);
  await listPrompts({ limit: 24, offset: 0, query: 'q1' });
  assert.equal(mock.listCalls, 64);
  await listPrompts({ limit: 24, offset: 0, query: 'q64' });
  assert.equal(mock.listCalls, 65);
  await listPrompts({ limit: 24, offset: 0, query: 'q0' });
  assert.equal(mock.listCalls, 66, 'oldest query key (q0) must be evicted at maxEntries cap');

  // Rejected DB queries are never cached and retry cleanly.
  setPromptGalleryClientForTests(mock.client);
  shouldFail = true;
  await assert.rejects(listPrompts({ limit: 24, offset: 0, query: 'retry-key' }), PromptGalleryError);
  shouldFail = false;
  const recovered = await listPrompts({ limit: 24, offset: 0, query: 'retry-key' });
  assert.equal(recovered.length, 1);
  assert.equal(mock.listCalls, 68);
});
