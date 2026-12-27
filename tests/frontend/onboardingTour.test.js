import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFrontend } from './loadFrontend.js';

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem(key) { return map.has(key) ? map.get(key) : null; },
    setItem(key, value) { map.set(key, String(value)); },
    removeItem(key) { map.delete(key); },
    clear() { map.clear(); },
  };
}

globalThis.localStorage = createMemoryStorage();

const {
  ALL_TOUR_CONTEXTS,
  TOUR_META,
  ROUTE_HASHES,
  resolveTourContext,
  tourButtonLabel,
  buildTourSteps,
  computeTourGeometry,
  readTourSeen,
  markTourSeen,
  resetAllTourSeen,
  readTourAutoEnabled,
  writeTourAutoEnabled,
  useTourStore,
} = await loadFrontend(`
  export * from './src/lib/navigation';
  export * from './src/lib/onboardingTour';
  export { useTourStore } from './src/store/useTourStore';
`);

test('every site route and free-create window has unique tour metadata and non-empty steps', () => {
  const expectedContexts = [...Object.keys(ROUTE_HASHES), 'free-create'];
  assert.deepEqual([...ALL_TOUR_CONTEXTS].sort(), expectedContexts.sort());

  const seenKeys = new Set();
  for (const ctx of ALL_TOUR_CONTEXTS) {
    const meta = TOUR_META[ctx];
    assert.ok(meta.label.length > 0, `${ctx} label`);
    assert.ok(!seenKeys.has(meta.seenKey), `unique seenKey for ${ctx}`);
    seenKeys.add(meta.seenKey);

    const steps = buildTourSteps(ctx);
    assert.ok(steps.length >= 3, `${ctx} has at least 3 steps`);
    const ids = new Set();
    for (const step of steps) {
      assert.ok(step.title.trim().length > 0, `${ctx}/${step.id} title`);
      assert.ok(step.body.trim().length > 0, `${ctx}/${step.id} body`);
      assert.ok(step.selectors.length > 0, `${ctx}/${step.id} selectors`);
      assert.ok(!ids.has(step.id), `unique step id ${step.id}`);
      ids.add(step.id);
    }
    assert.match(tourButtonLabel(ctx), new RegExp(meta.label));
  }
});

test('resolveTourContext prioritizes free-create when the floating workspace is open', () => {
  assert.equal(resolveTourContext('home', false), 'home');
  assert.equal(resolveTourContext('assets', false), 'assets');
  assert.equal(resolveTourContext('home', true), 'free-create');
  assert.equal(resolveTourContext('yinghua', true), 'free-create');
});

test('per-stage memory tracks each workspace independently and supports full reset', () => {
  const storage = createMemoryStorage();
  assert.equal(readTourSeen('home', storage), false);
  assert.equal(readTourSeen('assets', storage), false);
  assert.equal(readTourSeen('free-create', storage), false);

  markTourSeen('home', storage);
  assert.equal(readTourSeen('home', storage), true);
  assert.equal(readTourSeen('assets', storage), false, 'finishing home must not silence assets tour');
  assert.equal(readTourSeen('yinghua', storage), false, 'finishing home must not silence yinghua tour');
  assert.equal(readTourSeen('free-create', storage), false, 'finishing home must not silence free-create tour');

  markTourSeen('assets', storage);
  markTourSeen('free-create', storage);
  resetAllTourSeen(storage);
  for (const ctx of ALL_TOUR_CONTEXTS) {
    assert.equal(readTourSeen(ctx, storage), false, `${ctx} cleared after reset`);
  }
});

test('useTourStore handles auto-continuation, lightbulb replay, step navigation, and auto-toggle', () => {
  globalThis.localStorage.clear();
  const store = useTourStore;
  store.getState().resetAll();

  assert.equal(store.getState().canAutoStart('home'), true);
  assert.equal(store.getState().canAutoStart('assets'), true);

  // Auto-start home tour without stealing focus.
  store.getState().markAutoTried('home');
  store.getState().start('home', { manual: false });
  assert.equal(store.getState().active, true);
  assert.equal(store.getState().startedManually, false);
  assert.equal(store.getState().stepIndex, 0);

  // Walk through all steps to completion.
  const homeSteps = buildTourSteps('home').length;
  for (let i = 0; i < homeSteps - 1; i++) {
    assert.equal(store.getState().next(), 'advanced');
    assert.equal(store.getState().stepIndex, i + 1);
    assert.equal(store.getState().startedManually, true);
  }
  store.getState().prev();
  assert.equal(store.getState().stepIndex, homeSteps - 2);
  assert.equal(store.getState().next(), 'advanced');
  assert.equal(store.getState().next(), 'finished');
  assert.equal(store.getState().active, false);
  assert.equal(readTourSeen('home'), true);
  assert.equal(store.getState().canAutoStart('home'), false);

  // Entering another page for the first time still auto-starts independently.
  assert.equal(store.getState().canAutoStart('assets'), true);

  // Clicking lightbulb replays home tour from step 1 and second click closes it.
  store.getState().toggle('home');
  assert.equal(store.getState().active, true);
  assert.equal(store.getState().context, 'home');
  assert.equal(store.getState().stepIndex, 0);
  assert.equal(store.getState().startedManually, true);
  store.getState().toggle('home');
  assert.equal(store.getState().active, false);

  // Disabling auto-popup stops remaining unseen pages from auto-starting, but lightbulb still works.
  store.getState().setAutoEnabled(false);
  assert.equal(readTourAutoEnabled(), false);
  assert.equal(store.getState().canAutoStart('assets'), false);
  store.getState().toggle('assets');
  assert.equal(store.getState().active, true);
  assert.equal(store.getState().context, 'assets');
  store.getState().close({ markSeen: true });

  // Reset restores auto-start across all pages.
  store.getState().resetAll();
  assert.equal(readTourAutoEnabled(), true);
  assert.equal(store.getState().canAutoStart('home'), true);
  assert.equal(store.getState().canAutoStart('assets'), true);
  writeTourAutoEnabled(true);
});

test('computeTourGeometry keeps spotlight and card inside desktop, tablet, and mobile viewports', () => {
  // Desktop target near top-right header (lightbulb) -> card drops cleanly below & clamped right.
  const topRight = computeTourGeometry(
    { width: 1440, height: 900 },
    { left: 1356, top: 26, right: 1396, bottom: 66, width: 40, height: 40 },
    { width: 372, height: 220 },
  );
  assert.ok(topRight.spot);
  assert.ok(topRight.card.left >= 16 && topRight.card.left + 372 <= 1440 - 16);
  assert.ok(topRight.card.top >= topRight.spot.top + topRight.spot.height);

  // Bottom target -> card flips above target.
  const bottomTarget = computeTourGeometry(
    { width: 1440, height: 900 },
    { left: 120, top: 800, right: 520, bottom: 860, width: 400, height: 60 },
    { width: 372, height: 220 },
  );
  assert.ok(bottomTarget.spot);
  assert.ok(bottomTarget.card.top + 220 <= bottomTarget.spot.top);
  assert.ok(bottomTarget.card.top >= 16);

  // Mobile 390x844 viewport -> card fits horizontally with 16px safe margins.
  const mobile = computeTourGeometry(
    { width: 390, height: 844 },
    { left: 326, top: 15, right: 370, bottom: 59, width: 44, height: 44 },
    { width: 358, height: 240 },
  );
  assert.ok(mobile.spot);
  assert.ok(mobile.card.left >= 16 && mobile.card.left + 358 <= 390 - 16);
  assert.ok(mobile.card.top >= 16 && mobile.card.top + 240 <= 844 - 16);

  // Missing target -> spotlight hidden and card centered cleanly.
  const missing = computeTourGeometry(
    { width: 768, height: 1024 },
    null,
    { width: 360, height: 220 },
  );
  assert.equal(missing.spot, null);
  assert.equal(missing.card.left, Math.round((768 - 360) / 2));
  assert.equal(missing.card.top, Math.round((1024 - 220) / 2));
});
