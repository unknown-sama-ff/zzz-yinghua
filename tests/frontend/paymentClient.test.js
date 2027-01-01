import assert from 'node:assert/strict';
import test from 'node:test';
import { readFile } from 'node:fs/promises';
import { loadFrontend } from './loadFrontend.js';

const source = await readFile(new URL('../../src/lib/paymentClient.ts', import.meta.url), 'utf8');
const { getSponsors } = await loadFrontend(
  source.replace("import { API_BASE } from './apiBase';", "const API_BASE = '/api';"),
);

test('getSponsors fetches public sponsors list without credentials: include', async (t) => {
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({
      ok: true,
      sponsors: [{ name: 'Alice', amount: '10.00', paidAt: '2026-08-01T10:00:00.000Z' }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  });

  const sponsors = await getSponsors();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, '/api/payments/sponsors');
  assert.equal(calls[0].init, undefined);
  assert.deepEqual(sponsors, [{ name: 'Alice', amount: '10.00', paidAt: '2026-08-01T10:00:00.000Z' }]);
});
