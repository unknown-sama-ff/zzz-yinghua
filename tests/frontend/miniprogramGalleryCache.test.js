import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFrontend } from './loadFrontend.js';

const {
  DEFAULT_GALLERY_CACHE_MAX_ENTRIES,
  GalleryImageCache,
  collectProtectedGalleryPaths,
  isValidImageUrl,
  prepareGalleryRows,
} = await loadFrontend("export * from './miniprogram/utils/galleryImageCache';");

const makeRow = (id, overrides = {}) => ({
  id,
  image_url: `https://storage.example.invalid/gallery/${id}.png`,
  style: '影画',
  character_name: `角色${id}`,
  prompt: 'prompt',
  provider: 'seedream',
  created_at: '2026-01-01T00:00:00Z',
  ...overrides,
});

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let galleryMountSeq = 0;

/**
 * Mount the real miniprogram/pages/gallery/gallery.ts module against an
 * in-memory WeChat runtime + virtual filesystem (zero production test hooks).
 */
async function mountRealGalleryPage(options = {}) {
  const prevWx = globalThis.wx;
  const prevPage = globalThis.Page;

  const files = new Set();
  const createdFiles = [];
  const unlinkedFiles = [];
  const toasts = [];
  const previews = [];
  const setDataHistory = [];
  let listCalls = 0;
  let proxyCalls = 0;
  let stopPullDownCalls = 0;
  let fileCounter = 0;

  let listHandler =
    options.onListGallery ||
    (() => ({ rows: Array.from({ length: 20 }, (_, i) => makeRow(i + 1)) }));
  let proxyHandler = options.onProxyImage || null;

  const fs = {
    accessSync(filePath) {
      if (filePath === '/user/cache') return;
      if (!files.has(filePath)) {
        throw new Error(`ENOENT: ${filePath}`);
      }
    },
    mkdirSync() {},
    writeFile({ filePath, success }) {
      files.add(filePath);
      createdFiles.push(filePath);
      success?.();
    },
    unlink({ filePath, success, fail }) {
      unlinkedFiles.push(filePath);
      if (files.delete(filePath)) {
        success?.();
      } else {
        fail?.({ errMsg: 'unlink:fail no such file' });
      }
    },
  };

  globalThis.wx = {
    env: { USER_DATA_PATH: '/user' },
    getStorageSync: () => 'test-session-token',
    getFileSystemManager: () => fs,
    showToast(opts) {
      toasts.push(opts);
    },
    previewImage(opts) {
      previews.push(opts);
    },
    stopPullDownRefresh() {
      stopPullDownCalls += 1;
    },
    request(req) {
      if (req.url.includes('/gallery?')) {
        listCalls += 1;
        Promise.resolve()
          .then(() => listHandler(listCalls, req))
          .then(
            (payload) => {
              req.success?.({ statusCode: 200, data: { ok: true, ...payload } });
            },
            (err) => {
              req.success?.({
                statusCode: 500,
                data: { ok: false, code: 'ERR', message: err?.message || 'list failed' },
              });
            },
          );
        return;
      }
      if (req.url.includes('/proxy-image?')) {
        proxyCalls += 1;
        const idx = ++fileCounter;
        const parsed = new URL(req.url);
        const imageUrl = parsed.searchParams.get('url') || '';
        const work = proxyHandler
          ? Promise.resolve().then(() => proxyHandler(imageUrl, idx, req))
          : Promise.resolve(new ArrayBuffer(16));
        work.then(
          (buf) => {
            req.success?.({ statusCode: 200, data: buf instanceof ArrayBuffer ? buf : new ArrayBuffer(16) });
          },
          () => {
            req.fail?.();
          },
        );
        return;
      }
      req.fail?.();
    },
  };

  let capturedOptions = null;
  globalThis.Page = (pageOpts) => {
    capturedOptions = pageOpts;
  };

  galleryMountSeq += 1;
  await loadFrontend(
    `import './miniprogram/pages/gallery/gallery';\nexport const mountId = ${galleryMountSeq};`,
  );
  assert.ok(capturedOptions, 'gallery.ts must register a Page');

  const page = {
    ...capturedOptions,
    data: structuredClone(capturedOptions.data),
    setData(patch) {
      setDataHistory.push(structuredClone(patch));
      Object.assign(this.data, patch);
    },
  };
  page.onLoad?.();

  return {
    page,
    files,
    createdFiles,
    unlinkedFiles,
    toasts,
    previews,
    setDataHistory,
    get listCalls() {
      return listCalls;
    },
    get proxyCalls() {
      return proxyCalls;
    },
    get stopPullDownCalls() {
      return stopPullDownCalls;
    },
    setListHandler(fn) {
      listHandler = fn;
    },
    setProxyHandler(fn) {
      proxyHandler = fn;
    },
    restore() {
      if (prevWx === undefined) delete globalThis.wx;
      else globalThis.wx = prevWx;
      if (prevPage === undefined) delete globalThis.Page;
      else globalThis.Page = prevPage;
    },
  };
}

test('GalleryImageCache reuses verified hits, evicts stale missing files, and touches LRU order', () => {
  const existingFiles = new Set(['/cache/1.png', '/cache/2.png', '/cache/3.png']);
  const unlinked = [];
  const cache = new GalleryImageCache({
    maxEntries: 2,
    fileExists: (p) => existingFiles.has(p),
    unlinkFile: (p) => unlinked.push(p),
  });

  cache.set('https://img/1.png', '/cache/1.png');
  cache.set('https://img/2.png', '/cache/2.png');
  assert.deepEqual(cache.keys(), ['https://img/1.png', 'https://img/2.png']);

  // Touching img/1 makes img/2 the oldest LRU entry.
  assert.equal(cache.getVerified('https://img/1.png'), '/cache/1.png');
  assert.deepEqual(cache.keys(), ['https://img/2.png', 'https://img/1.png']);

  // Adding img/3 evicts img/2 (unprotected) and unlinks /cache/2.png.
  cache.set('https://img/3.png', '/cache/3.png');
  assert.deepEqual(cache.keys(), ['https://img/1.png', 'https://img/3.png']);
  assert.deepEqual(unlinked, ['/cache/2.png']);

  // If the OS removes /cache/1.png from disk, getVerified drops the stale entry without unlinking it.
  existingFiles.delete('/cache/1.png');
  assert.equal(cache.getVerified('https://img/1.png'), null);
  assert.equal(cache.size, 1);
  assert.deepEqual(unlinked, ['/cache/2.png']);
});

test('GalleryImageCache coalesces concurrent downloads, never caches rejections, and guards invalid URLs', async () => {
  const files = new Set();
  const cache = new GalleryImageCache({
    maxEntries: DEFAULT_GALLERY_CACHE_MAX_ENTRIES,
    fileExists: (p) => files.has(p),
  });

  // Invalid / empty URLs reject immediately without calling download or polluting cache/inFlight.
  let downloadCalls = 0;
  for (const invalid of ['', '   ', null, undefined]) {
    assert.equal(isValidImageUrl(invalid), false);
    await assert.rejects(
      cache.resolve(invalid, async () => {
        downloadCalls += 1;
        return '/cache/never.png';
      }),
      /Invalid image URL/,
    );
  }
  assert.equal(downloadCalls, 0);
  assert.equal(cache.size, 0);
  assert.equal(cache.inFlightSize, 0);

  // Concurrent requests for the same URL coalesce into a single download promise.
  const gate = deferred();
  const url = 'https://img/shared.png';
  const p1 = cache.resolve(url, async () => {
    downloadCalls += 1;
    const p = await gate.promise;
    files.add(p);
    return p;
  });
  const p2 = cache.resolve(url, async () => {
    downloadCalls += 1;
    return '/cache/should-not-run.png';
  });
  assert.equal(p1, p2);
  assert.equal(cache.inFlightSize, 1);

  gate.resolve('/cache/shared.png');
  assert.deepEqual(await Promise.all([p1, p2]), ['/cache/shared.png', '/cache/shared.png']);
  assert.equal(downloadCalls, 1);
  assert.equal(cache.inFlightSize, 0);

  // Subsequent resolve hits verified cache with 0 extra downloads.
  assert.equal(
    await cache.resolve(url, async () => {
      downloadCalls += 1;
      return '/cache/again.png';
    }),
    '/cache/shared.png',
  );
  assert.equal(downloadCalls, 1);

  // Failed download is NOT cached and clears inFlight before rejection settles, allowing immediate retry.
  const failUrl = 'https://img/flaky.png';
  let flakyAttempts = 0;
  const failA = cache.resolve(failUrl, async () => {
    flakyAttempts += 1;
    throw new Error('network down');
  });
  const failB = cache.resolve(failUrl, async () => {
    flakyAttempts += 1;
    return '/cache/unused.png';
  });
  assert.equal(failA, failB);
  await assert.rejects(failA, /network down/);
  assert.equal(flakyAttempts, 1);
  assert.equal(cache.inFlightSize, 0);
  assert.equal(cache.peek(failUrl), undefined);

  const recovered = await cache.resolve(failUrl, async () => {
    flakyAttempts += 1;
    files.add('/cache/recovered.png');
    return '/cache/recovered.png';
  });
  assert.equal(recovered, '/cache/recovered.png');
  assert.equal(flakyAttempts, 2);
});

test('GalleryImageCache protects active rows, preview path, and shared paths during LRU eviction', () => {
  const protectedPaths = new Set(['/cache/1.png', '/cache/preview.png']);
  const unlinked = [];
  const cache = new GalleryImageCache({
    maxEntries: 3,
    fileExists: () => true,
    unlinkFile: (p) => unlinked.push(p),
    getProtectedPaths: () => protectedPaths,
  });

  cache.set('u1', '/cache/1.png'); // oldest, but protected!
  cache.set('u2', '/cache/2.png'); // unprotected -> should be evicted first
  cache.set('u3', '/cache/preview.png'); // protected preview!

  // Inserting u4 exceeds maxEntries=3: skips protected u1, evicts unprotected u2.
  cache.set('u4', '/cache/4.png');
  assert.deepEqual(unlinked, ['/cache/2.png']);
  assert.equal(cache.peek('u1'), '/cache/1.png');
  assert.equal(cache.peek('u3'), '/cache/preview.png');
  assert.equal(cache.size, 3);

  // If ALL entries are protected, cache temporarily retains them instead of deleting active files.
  protectedPaths.add('/cache/4.png');
  cache.set('u5', '/cache/5.png');
  assert.deepEqual(unlinked, ['/cache/2.png']);
  assert.equal(cache.size, 4);

  // Once old paths leave protection, evictIfNeeded cleans them up cleanly.
  protectedPaths.delete('/cache/1.png');
  protectedPaths.delete('/cache/preview.png');
  cache.evictIfNeeded();
  assert.deepEqual(unlinked, ['/cache/2.png', '/cache/1.png']);
  assert.equal(cache.size, 3);

  // Shared-path guard: never unlink a file while another key still points to it.
  const sharedUnlinked = [];
  const sharedCache = new GalleryImageCache({
    maxEntries: 2,
    fileExists: () => true,
    unlinkFile: (p) => sharedUnlinked.push(p),
  });
  sharedCache.set('a', '/cache/same.png');
  sharedCache.set('b', '/cache/same.png');
  sharedCache.set('c', '/cache/c.png'); // evicts 'a', but 'b' still maps to /cache/same.png!
  assert.deepEqual(sharedUnlinked, []);
  sharedCache.set('d', '/cache/d.png'); // evicts 'b', now /cache/same.png has zero refs -> unlink!
  assert.deepEqual(sharedUnlinked, ['/cache/same.png']);

  // Fail-safe: if getProtectedPaths throws, skip eviction rather than risking active file deletion.
  const throwUnlinked = [];
  const safeCache = new GalleryImageCache({
    maxEntries: 1,
    fileExists: () => true,
    unlinkFile: (p) => throwUnlinked.push(p),
    getProtectedPaths: () => {
      throw new Error('boom');
    },
  });
  safeCache.set('x1', '/cache/x1.png');
  safeCache.set('x2', '/cache/x2.png');
  assert.deepEqual(throwUnlinked, []);
  assert.equal(safeCache.size, 2);
});

test('prepareGalleryRows and collectProtectedGalleryPaths handle hits, misses, and invalid URLs', () => {
  const files = new Set(['/cache/1.png']);
  const cache = new GalleryImageCache({
    fileExists: (p) => files.has(p),
  });
  cache.set('https://img/1.png', '/cache/1.png');

  const { rows, missingRows } = prepareGalleryRows(
    [
      makeRow(1, { image_url: 'https://img/1.png' }),
      makeRow(2, { image_url: 'https://img/2.png' }),
      makeRow(3, { image_url: '' }),
    ],
    cache,
  );

  assert.equal(rows[0].localPath, '/cache/1.png');
  assert.equal(rows[0].loading, false);
  assert.equal(rows[0].failed, false);

  assert.equal(rows[1].localPath, '');
  assert.equal(rows[1].loading, true);
  assert.equal(rows[1].failed, false);

  assert.equal(rows[2].localPath, '');
  assert.equal(rows[2].loading, false);
  assert.equal(rows[2].failed, true);

  assert.deepEqual(missingRows.map((r) => r.id), [2]);

  const protectedSet = collectProtectedGalleryPaths(
    [{ localPath: '/cache/a.png' }],
    [{ localPath: '/cache/b.png' }],
    '/cache/preview.png',
  );
  assert.deepEqual(
    Array.from(protectedSet).sort(),
    ['/cache/a.png', '/cache/b.png', '/cache/preview.png'],
  );
});

test('real gallery page: onShow after preview/tab return reuses local files with 0 proxy downloads and 0 flicker', async () => {
  const env = await mountRealGalleryPage();
  try {
    // Initial cold open: 20 rows downloaded via /api/proxy-image.
    await env.page.loadGallery();
    assert.equal(env.listCalls, 1);
    assert.equal(env.proxyCalls, 20);
    assert.equal(env.createdFiles.length, 20);
    assert.equal(env.page.data.loading, false);
    assert.equal(env.page.data.rows.length, 20);
    assert.ok(env.page.data.rows.every((r) => r.localPath && !r.loading && !r.failed));

    const firstPaths = env.page.data.rows.map((r) => r.localPath);

    // Simulate 4 preview open/close + tab return cycles (5 shows total).
    for (let cycle = 0; cycle < 4; cycle += 1) {
      const targetPath = env.page.data.rows[cycle].localPath;
      env.page.onPreview({ currentTarget: { dataset: { url: targetPath } } });
      assert.equal(env.page._lastPreviewPath, targetPath);

      const historyBefore = env.setDataHistory.length;
      await env.page.loadGallery();

      // Zero flicker: neither page-level loading nor any row loading toggled true!
      const newPatches = env.setDataHistory.slice(historyBefore);
      assert.ok(
        newPatches.every((p) => p.loading !== true),
        'cached onShow should not flash page-level loading',
      );
      const rowsPatch = newPatches.find((p) => Array.isArray(p.rows));
      assert.ok(rowsPatch, 'onShow must still refresh rows from listGallery()');
      assert.ok(
        rowsPatch.rows.every((r) => r.localPath && r.loading === false && r.failed === false),
        'every cached row is pre-populated before setData with zero loading flicker',
      );
    }

    // 5 total shows (1 cold + 4 returns): listGallery called 5x, proxyImageToFile ONLY 20x (0 repeat downloads!).
    assert.equal(env.listCalls, 5);
    assert.equal(env.proxyCalls, 20, 'repeat shows trigger 0 /api/proxy-image downloads (20 -> 0)');
    assert.equal(env.createdFiles.length, 20, 'zero duplicate/orphaned cache files created');
    assert.deepEqual(env.page.data.rows.map((r) => r.localPath), firstPaths);

    // Live updates still appear immediately: 1 new item added, 1 old item deleted -> only 1 download!
    env.setListHandler(() => ({
      rows: [makeRow(21), ...Array.from({ length: 19 }, (_, i) => makeRow(i + 1))],
    }));
    await env.page.loadGallery();
    assert.equal(env.listCalls, 6);
    assert.equal(env.proxyCalls, 21, 'only the single new gallery item is downloaded');
    assert.equal(env.page.data.rows[0].id, 21);
    assert.ok(env.page.data.rows[0].localPath);

    // Missing local file on disk triggers clean re-download of only that missing file.
    const deletedPath = env.page.data.rows[1].localPath;
    env.files.delete(deletedPath);
    await env.page.loadGallery();
    assert.equal(env.proxyCalls, 22, 'only the single missing-on-disk file is re-downloaded');
    assert.notEqual(env.page.data.rows[1].localPath, deletedPath);
    assert.ok(env.files.has(env.page.data.rows[1].localPath));
  } finally {
    env.restore();
  }
});

test('real gallery page: active-path-safe LRU eviction caps at 60 without unlinking displayed or previewed files', async () => {
  const env = await mountRealGalleryPage();
  try {
    // Load pages 1..3 (60 unique images, filling the cap of 60).
    let page1FirstPath = '';
    for (let batch = 0; batch < 3; batch += 1) {
      const startId = batch * 20 + 1;
      env.setListHandler(() => ({
        rows: Array.from({ length: 20 }, (_, i) => makeRow(startId + i)),
      }));
      await env.page.loadGallery();
      if (batch === 0) {
        page1FirstPath = env.page.data.rows[0].localPath;
      }
    }
    assert.equal(env.proxyCalls, 60);
    assert.equal(env.unlinkedFiles.length, 0);

    // User opens wx.previewImage on the OLDEST cached file (page 1, item 1).
    env.page.onPreview({ currentTarget: { dataset: { url: page1FirstPath } } });

    // Load page 4 (items 61..80): 20 unprotected entries must be evicted, NEVER page1FirstPath or active rows!
    env.setListHandler(() => ({
      rows: Array.from({ length: 20 }, (_, i) => makeRow(61 + i)),
    }));
    await env.page.loadGallery();

    assert.equal(env.proxyCalls, 80);
    assert.equal(env.unlinkedFiles.length, 20, '20 stale unprotected files are evicted and unlinked');
    assert.equal(env.files.size, 60, 'live cache files on disk stay capped at maxEntries=60');
    assert.ok(
      env.files.has(page1FirstPath) && !env.unlinkedFiles.includes(page1FirstPath),
      'active previewed file is NEVER unlinked even when it is the oldest LRU entry',
    );
    for (const row of env.page.data.rows) {
      assert.ok(
        env.files.has(row.localPath) && !env.unlinkedFiles.includes(row.localPath),
        `currently displayed file ${row.localPath} must never be unlinked`,
      );
    }
  } finally {
    env.restore();
  }
});

test('real gallery page: loadSeq race discards stale responses, stale errors, and only clears loading for latest seq', async () => {
  const env = await mountRealGalleryPage();
  try {
    const req1 = deferred();
    const req2 = deferred();
    let callNum = 0;
    env.setListHandler(() => {
      callNum += 1;
      return callNum === 1 ? req1.promise : req2.promise;
    });

    // Overlap two cold loadGallery() calls.
    const load1 = env.page.loadGallery();
    assert.equal(env.page.data.loading, true);

    const load2 = env.page.loadGallery();
    assert.equal(env.page.data.loading, true);

    // Older Call 1 fails while Call 2 is still in flight -> no stale toast, loading stays true!
    req1.reject(new Error('stale timeout'));
    await load1;
    assert.equal(env.toasts.length, 0, 'stale rejection must not trigger wx.showToast');
    assert.equal(env.page.data.loading, true, 'stale finally must not clear loading for newer seq');

    // Newer Call 2 resolves -> updates rows and clears loading.
    req2.resolve({ rows: [makeRow(201), makeRow(202)] });
    await load2;
    assert.equal(env.page.data.loading, false);
    assert.deepEqual(env.page.data.rows.map((r) => r.id), [201, 202]);

    // Second race: Call 3 resolves AFTER Call 4 -> Call 3's rows and downloads are discarded!
    const req3 = deferred();
    const req4 = deferred();
    let phase2Call = 0;
    env.setListHandler(() => {
      phase2Call += 1;
      return phase2Call === 1 ? req3.promise : req4.promise;
    });

    const load3 = env.page.loadGallery();
    const load4 = env.page.loadGallery();

    req4.resolve({ rows: [makeRow(301)] });
    await load4;
    const proxyCallsAfter4 = env.proxyCalls;
    assert.deepEqual(env.page.data.rows.map((r) => r.id), [301]);

    req3.resolve({ rows: [makeRow(999)] });
    await load3;
    assert.deepEqual(env.page.data.rows.map((r) => r.id), [301], 'stale list response is discarded');
    assert.equal(env.proxyCalls, proxyCallsAfter4, 'stale list response starts zero image downloads');

    // Third race: Call 5 is mid-download (batch 1 of 2) when Call 6 supersedes it.
    const slowDownload = deferred();
    env.setListHandler(() => ({
      rows: Array.from({ length: 5 }, (_, i) => makeRow(500 + i)),
    }));
    env.setProxyHandler((imageUrl) => {
      if (imageUrl.includes('/500.png')) return slowDownload.promise;
      return new ArrayBuffer(16);
    });

    const load5 = env.page.loadGallery();
    // Wait until batch 1 (items 500..503) has started and item 500 is awaiting slowDownload.
    await new Promise((r) => setTimeout(r, 15));

    env.setListHandler(() => ({ rows: [makeRow(600)] }));
    const load6 = env.page.loadGallery();
    await load6;
    assert.deepEqual(env.page.data.rows.map((r) => r.id), [600]);
    const callsBeforeSlowDone = env.proxyCalls;

    // Release slow download from stale Call 5: must NOT touch Call 6's rows or start batch 2 (item 504)!
    slowDownload.resolve(new ArrayBuffer(16));
    await load5;
    assert.deepEqual(env.page.data.rows.map((r) => r.id), [600]);
    assert.equal(env.proxyCalls, callsBeforeSlowDone, 'stale batch loop aborts remaining chunks');

    // Unload invalidates in-flight load so post-unload completion never calls setData.
    const req7 = deferred();
    env.setListHandler(() => req7.promise);
    const load7 = env.page.loadGallery();
    const patchesBeforeUnload = env.setDataHistory.length;
    env.page.onUnload();
    req7.resolve({ rows: [makeRow(700)] });
    await load7;
    assert.equal(
      env.setDataHistory.length,
      patchesBeforeUnload,
      'onUnload prevents post-unload setData calls',
    );
  } finally {
    env.restore();
  }
});

test('real gallery page: duplicate URLs coalesce into 1 proxy download and failed rows retry cleanly', async () => {
  const sharedUrl = 'https://storage.example.invalid/gallery/dup.png';
  const flakyUrl = 'https://storage.example.invalid/gallery/flaky.png';
  let flakyAttempts = 0;

  const env = await mountRealGalleryPage({
    onListGallery: () => ({
      rows: [
        makeRow(1, { image_url: sharedUrl }),
        makeRow(2, { image_url: sharedUrl }),
        makeRow(3, { image_url: flakyUrl }),
      ],
    }),
    onProxyImage: (imageUrl) => {
      if (imageUrl === flakyUrl) {
        flakyAttempts += 1;
        if (flakyAttempts === 1) {
          return Promise.reject(new Error('transient proxy failure'));
        }
      }
      return new ArrayBuffer(16);
    },
  });

  try {
    await env.page.loadGallery();
    // 2 rows share sharedUrl -> 1 download; 1 flakyUrl -> 1 failed attempt => 2 proxy calls total.
    assert.equal(env.proxyCalls, 2);
    assert.equal(env.page.data.rows[0].localPath, env.page.data.rows[1].localPath);
    assert.equal(env.page.data.rows[0].failed, false);
    assert.equal(env.page.data.rows[1].failed, false);
    assert.equal(env.page.data.rows[2].localPath, '');
    assert.equal(env.page.data.rows[2].loading, false);
    assert.equal(env.page.data.rows[2].failed, true);

    // Next onShow reuses sharedUrl (0 downloads) and retries only flakyUrl (1 download).
    await env.page.loadGallery();
    assert.equal(env.proxyCalls, 3);
    assert.ok(env.page.data.rows[2].localPath);
    assert.equal(env.page.data.rows[2].loading, false);
    assert.equal(env.page.data.rows[2].failed, false);
  } finally {
    env.restore();
  }
});
