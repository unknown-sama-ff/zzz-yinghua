import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFrontend } from './loadFrontend.js';

const {
  GALLERY_SAVED_EVENT,
  GALLERY_DELETED_EVENT,
  parseGallerySavedRow,
  parseGalleryDeletedId,
  prependGalleryRow,
  removeGalleryRow,
  appendUniqueGalleryRows,
  resolveGallerySavedEvent,
  createPuzzleGalleryPool,
} = await loadFrontend(`
  export {
    GALLERY_SAVED_EVENT,
    GALLERY_DELETED_EVENT,
    parseGallerySavedRow,
    parseGalleryDeletedId,
    prependGalleryRow,
    removeGalleryRow,
    appendUniqueGalleryRows,
    resolveGallerySavedEvent,
  } from './src/lib/galleryClient';
  export { createPuzzleGalleryPool } from './src/lib/puzzleGallery';
`);

const makeRow = (id, overrides = {}) => ({
  id,
  image_url: `https://example.invalid/${id}.webp`,
  style: '影画合成',
  character_name: '测试角色',
  prompt: 'prompt',
  provider: 'viewer-composite',
  created_at: '2026-01-01T00:00:00Z',
  ...overrides,
});

test('gallery event names and payload parsers validate saved rows and deleted ids', () => {
  assert.equal(GALLERY_SAVED_EVENT, 'yinghua:gallery-saved');
  assert.equal(GALLERY_DELETED_EVENT, 'yinghua:gallery-deleted');

  // Minimal valid payload normalizes optional string fields.
  assert.deepEqual(parseGallerySavedRow({ id: 7, image_url: 'https://example.invalid/7.webp' }), {
    id: 7,
    image_url: 'https://example.invalid/7.webp',
    style: '',
    character_name: '',
    prompt: '',
    provider: '',
    created_at: '',
  });
  assert.equal(parseGallerySavedRow({ id: 'uuid-1', image_url: 'https://example.invalid/u.webp' })?.id, 'uuid-1');

  // Invalid / missing payloads return null so listeners fall back safely.
  for (const invalid of [
    undefined,
    null,
    'not-an-object',
    {},
    { id: 1 },
    { id: 1, image_url: '' },
    { id: 1, image_url: '   ' },
    { id: '', image_url: 'https://example.invalid/x.webp' },
    { id: Number.NaN, image_url: 'https://example.invalid/x.webp' },
    { image_url: 'https://example.invalid/x.webp' },
  ]) {
    assert.equal(parseGallerySavedRow(invalid), null);
  }

  assert.equal(parseGalleryDeletedId({ id: 0 }), 0);
  assert.equal(parseGalleryDeletedId({ id: 42 }), 42);
  assert.equal(parseGalleryDeletedId({ id: 'qa-1' }), 'qa-1');
  for (const invalid of [undefined, null, {}, { id: '' }, { id: '   ' }, { id: Number.NaN }, { id: null }]) {
    assert.equal(parseGalleryDeletedId(invalid), null);
  }
});

test('resolveGallerySavedEvent applies incrementally only when loaded, idle, error-free, and detail is valid', () => {
  const row = makeRow(10);
  const idle = { hasLoaded: true, fetching: false, hasError: false };

  const ok = resolveGallerySavedEvent(row, idle);
  assert.equal(ok.mode, 'incremental');
  assert.deepEqual(ok.row, row);

  // Fall back to refresh whenever initial load has not completed, a fetch is in flight,
  // an error is active, or the event detail is missing/malformed.
  assert.deepEqual(resolveGallerySavedEvent(row, { hasLoaded: false, fetching: false, hasError: false }), { mode: 'refresh' });
  assert.deepEqual(resolveGallerySavedEvent(row, { hasLoaded: true, fetching: true, hasError: false }), { mode: 'refresh' });
  assert.deepEqual(resolveGallerySavedEvent(row, { hasLoaded: true, fetching: false, hasError: true }), { mode: 'refresh' });
  assert.deepEqual(resolveGallerySavedEvent(undefined, idle), { mode: 'refresh' });
  assert.deepEqual(resolveGallerySavedEvent({ id: 10, image_url: '' }, idle), { mode: 'refresh' });
});

test('gallery list helpers deduplicate by String(id) on prepend, remove, and paginated loadMore', () => {
  const initial = [makeRow(2), makeRow(1)];

  const prepended = prependGalleryRow(initial, makeRow(3));
  assert.deepEqual(prepended.map((row) => row.id), [3, 2, 1]);
  assert.deepEqual(initial.map((row) => row.id), [2, 1], 'input array is not mutated');

  // Prepending a matching string/numeric id replaces rather than duplicating.
  const dedupedPrepend = prependGalleryRow(prepended, makeRow('2', { style: '更新' }));
  assert.deepEqual(dedupedPrepend.map((row) => String(row.id)), ['2', '3', '1']);
  assert.equal(dedupedPrepend[0].style, '更新');

  // Removing matches regardless of string vs numeric id.
  const removed = removeGalleryRow(dedupedPrepend, 2);
  assert.deepEqual(removed.map((row) => row.id), [3, 1]);

  // loadMore append deduplicates overlaps caused by concurrent external saves.
  const appended = appendUniqueGalleryRows(removed, [makeRow('1'), makeRow(0), makeRow(0), makeRow(-1)]);
  assert.deepEqual(appended.map((row) => row.id), [3, 1, 0, -1]);

  // Returns previous reference when all incoming rows are duplicates.
  const unchanged = appendUniqueGalleryRows(appended, [makeRow(3), makeRow('0')]);
  assert.equal(unchanged, appended);
});

test('end-to-end save and delete event syncing triggers zero DB-backed gallery/puzzle reads once loaded', async () => {
  let galleryReads = 0;
  let puzzleReads = 0;
  let galleryRows = [];
  let hasLoaded = false;
  let fetching = false;
  let hasError = false;

  const loadGallery = async () => {
    fetching = true;
    galleryReads++;
    galleryRows = [makeRow(2), makeRow(1)];
    hasLoaded = true;
    fetching = false;
    hasError = false;
  };
  const puzzlePool = createPuzzleGalleryPool(async () => {
    puzzleReads++;
    return [makeRow(2), makeRow(1)];
  }, () => 1000);

  await loadGallery();
  await puzzlePool.get();
  assert.equal(galleryReads, 1);
  assert.equal(puzzleReads, 1);

  const onSaved = (event) => {
    const action = resolveGallerySavedEvent(event.detail, { hasLoaded, fetching, hasError });
    if (action.mode === 'refresh') { void loadGallery(); }
    else { galleryRows = prependGalleryRow(galleryRows, action.row); }
    const parsed = parseGallerySavedRow(event.detail);
    if (parsed) puzzlePool.prepend(parsed);
    else puzzlePool.invalidate();
  };
  const onDeleted = (event) => {
    const id = parseGalleryDeletedId(event.detail);
    if (id !== null) {
      galleryRows = removeGalleryRow(galleryRows, id);
      puzzlePool.remove(id);
    } else {
      puzzlePool.invalidate();
    }
  };

  // 10 saves + 10 deletes produce 0 extra reads for both Gallery and Puzzle.
  for (let i = 100; i < 110; i++) {
    onSaved(new CustomEvent(GALLERY_SAVED_EVENT, { detail: makeRow(i) }));
    assert.equal((await puzzlePool.get())[0].id, i);
  }
  assert.equal(galleryRows.length, 12);
  for (let i = 100; i < 110; i++) {
    onDeleted(new CustomEvent(GALLERY_DELETED_EVENT, { detail: { id: i } }));
    await puzzlePool.get();
  }
  assert.deepEqual(galleryRows.map((row) => row.id), [2, 1]);
  assert.deepEqual((await puzzlePool.get()).map((row) => row.id), [2, 1]);
  assert.equal(galleryReads, 1, 'no gallery DB refetch during 10 saves + 10 deletes');
  assert.equal(puzzleReads, 1, 'no puzzle DB refetch during 10 saves + 10 deletes');

  // Missing detail safely falls back to refresh + invalidate.
  onSaved(new Event(GALLERY_SAVED_EVENT));
  await puzzlePool.get();
  assert.equal(galleryReads, 2);
  assert.equal(puzzleReads, 2);
});
