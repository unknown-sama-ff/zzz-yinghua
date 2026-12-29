import assert from 'node:assert/strict';
import test from 'node:test';
import { loadFrontend } from './loadFrontend.js';

const { formatTime } = await loadFrontend("export { formatTime } from './src/lib/formatTime';");
const instant = '2024-12-31T16:03:59Z';

test('reuses only the last fixed-zone formatter across timestamps', (t) => {
  const constructor = t.mock.method(Intl, 'DateTimeFormat');
  assert.equal(formatTime(instant, 'UTC'), '2024-12-31 16:03');
  assert.equal(formatTime(instant, 'Asia/Shanghai'), '2025-01-01 00:03');
  assert.equal(formatTime('2024-12-31T17:04:00Z', 'Asia/Shanghai'), '2025-01-01 01:04');
  assert.equal(constructor.mock.callCount(), 2);
  assert.equal(formatTime(instant, 'UTC'), '2024-12-31 16:03');
  assert.equal(constructor.mock.callCount(), 3);
});

test('invalid dates short-circuit and invalid zones keep throwing after a valid call', () => {
  assert.equal(formatTime('invalid', 'Invalid/Zone'), '--');
  assert.equal(formatTime(instant, 'Asia/Shanghai'), '2025-01-01 00:03');
  assert.throws(() => formatTime(instant, 'Invalid/Zone'), RangeError);
  assert.throws(() => formatTime(instant, 'Invalid/Zone'), RangeError);
  assert.equal(formatTime(instant, 'Asia/Shanghai'), '2025-01-01 00:03');
});

test('omitted and empty zones preserve local wall time', () => {
  const local = '2024-06-14T09:05:42';
  assert.equal(formatTime(local), '2024-06-14 09:05');
  assert.equal(formatTime(local, ''), '2024-06-14 09:05');
});
