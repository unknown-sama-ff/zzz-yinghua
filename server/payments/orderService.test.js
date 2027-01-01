import assert from 'node:assert/strict';
import { once } from 'node:events';
import test from 'node:test';
import {
  applyTradeQuery,
  applyWechatTradeQuery,
  isStorageError,
  listPaidSponsors,
  recordNotifyAndApply,
  recordWechatNotifyAndApply,
  setOrderServiceClientForTests,
} from './orderService.js';

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeSupabase({ orders = [], events = [], onListPaid } = {}) {
  const orderRows = orders.map((row) => ({ ...row }));
  const eventRows = events.map((row) => ({ ...row }));
  let listPaidQueries = 0;

  function matchesFilters(row, filters) {
    for (const filter of filters) {
      if (filter.op === 'eq' && row[filter.col] !== filter.val) return false;
      if (filter.op === 'in' && !filter.vals.includes(row[filter.col])) return false;
      if (filter.op === 'is' && (filter.val === null ? row[filter.col] != null : row[filter.col] !== filter.val)) return false;
      if (filter.op === 'not_is' && (filter.val === null ? row[filter.col] == null : row[filter.col] === filter.val)) return false;
    }
    return true;
  }

  function makeTable(table) {
    const store = table === 'sponsor_orders' ? orderRows : eventRows;
    return {
      select(columns) {
        const filters = [];
        let orderBy = null;
        const builder = {
          eq(col, val) { filters.push({ op: 'eq', col, val }); return builder; },
          in(col, vals) { filters.push({ op: 'in', col, vals }); return builder; },
          is(col, val) { filters.push({ op: 'is', col, val }); return builder; },
          not(col, op, val) {
            if (op === 'is') filters.push({ op: 'not_is', col, val });
            return builder;
          },
          order(col, opts = {}) { orderBy = { col, ascending: opts.ascending !== false }; return builder; },
          async limit(n) {
            const isPaidListQuery = table === 'sponsor_orders'
              && columns === 'sponsor_name, amount_text, paid_at';
            if (isPaidListQuery) {
              listPaidQueries += 1;
              if (onListPaid) {
                const custom = await onListPaid({ queryNumber: listPaidQueries, limit: n, orderRows });
                if (custom !== undefined) return custom;
              }
            }
            let matched = store.filter((row) => matchesFilters(row, filters));
            if (orderBy) {
              matched = [...matched].sort((a, b) => {
                const av = String(a[orderBy.col] ?? '');
                const bv = String(b[orderBy.col] ?? '');
                return orderBy.ascending ? av.localeCompare(bv) : bv.localeCompare(av);
              });
            }
            return {
              data: matched.slice(0, n).map((row) => ({ ...row })),
              error: null,
            };
          },
          async maybeSingle() {
            const found = store.find((row) => matchesFilters(row, filters));
            return { data: found ? { ...found } : null, error: null };
          },
        };
        return builder;
      },
      update(patch) {
        const filters = [];
        const builder = {
          eq(col, val) { filters.push({ op: 'eq', col, val }); return builder; },
          in(col, vals) { filters.push({ op: 'in', col, vals }); return builder; },
          is(col, val) { filters.push({ op: 'is', col, val }); return builder; },
          select() {
            return {
              async maybeSingle() {
                const found = store.find((row) => matchesFilters(row, filters));
                if (!found) return { data: null, error: null };
                Object.assign(found, patch);
                return { data: { ...found }, error: null };
              },
            };
          },
        };
        return builder;
      },
      async insert(row) {
        if (table === 'payment_notify_events' && eventRows.some((e) => e.notify_key === row.notify_key)) {
          return { data: null, error: { code: '23505', message: 'duplicate key' } };
        }
        store.push({ ...row });
        return { data: { ...row }, error: null };
      },
    };
  }

  return {
    client: { from: makeTable },
    orderRows,
    eventRows,
    get listPaidQueries() { return listPaidQueries; },
  };
}

function withAlipayEnv(t) {
  const keys = ['ALIPAY_APP_ID', 'ALIPAY_PRIVATE_KEY', 'ALIPAY_PUBLIC_KEY', 'ALIPAY_SELLER_ID', 'ALIPAY_SELLER_EMAIL', 'ALIPAY_GATEWAY'];
  const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.ALIPAY_APP_ID = '2021000000000001';
  process.env.ALIPAY_PRIVATE_KEY = 'test-private-key';
  process.env.ALIPAY_PUBLIC_KEY = 'test-public-key';
  process.env.ALIPAY_SELLER_ID = '2088000000000001';
  delete process.env.ALIPAY_SELLER_EMAIL;
  delete process.env.ALIPAY_GATEWAY;
  t.after(() => {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
}

test('listPaidSponsors coalesces 50 concurrent calls and caches 50 sequential calls into 1 DB query with mutation isolation', async (t) => {
  t.after(() => setOrderServiceClientForTests(null));
  const dbStarted = createDeferred();
  const dbGate = createDeferred();
  const fake = createFakeSupabase({
    orders: [
      { order_no: 'ORD-1', sponsor_name: 'Alice', amount_text: '20.00', status: 'paid', paid_at: '2026-08-01T10:00:00.000Z' },
      { order_no: 'ORD-2', sponsor_name: 'Bob', amount_text: '10.00', status: 'paid', paid_at: '2026-08-01T09:00:00.000Z' },
    ],
    async onListPaid() {
      dbStarted.resolve();
      await dbGate.promise;
    },
  });
  setOrderServiceClientForTests(fake.client);

  const concurrentPromise = Promise.all(Array.from({ length: 50 }, () => listPaidSponsors(50)));
  await dbStarted.promise;
  assert.equal(fake.listPaidQueries, 1, '50 concurrent calls must coalesce to a single DB query');
  dbGate.resolve();
  const concurrentResults = await concurrentPromise;
  assert.equal(concurrentResults.length, 50);
  assert.equal(concurrentResults[0][0].sponsor_name, 'Alice');

  // Mutate one caller's result and verify sibling callers and cached rows remain intact.
  concurrentResults[0][0].sponsor_name = 'Tampered';
  concurrentResults[0].push({ sponsor_name: 'Injected', amount_text: '999.00', paid_at: '2026-08-01T11:00:00.000Z' });
  assert.equal(concurrentResults[1][0].sponsor_name, 'Alice');
  assert.equal(concurrentResults[1].length, 2);

  for (let i = 0; i < 50; i += 1) {
    const rows = await listPaidSponsors(50);
    assert.equal(rows.length, 2);
    assert.equal(rows[0].sponsor_name, 'Alice');
    rows[0].sponsor_name = `Mutated-${i}`;
  }
  assert.equal(fake.listPaidQueries, 1, '50 concurrent + 50 sequential calls within TTL must execute only 1 DB query');
});

test('listPaidSponsors uses distinct cache keys per normalized limit and enforces maxEntries=8 cap', async (t) => {
  t.after(() => setOrderServiceClientForTests(null));
  const orders = Array.from({ length: 12 }, (_, idx) => ({
    order_no: `ORD-${idx + 1}`,
    sponsor_name: `Sponsor-${idx + 1}`,
    amount_text: '5.00',
    status: 'paid',
    paid_at: new Date(Date.UTC(2026, 7, 1, 0, idx)).toISOString(),
  }));
  const fake = createFakeSupabase({ orders });
  setOrderServiceClientForTests(fake.client);

  // Normalized equivalents share key 50.
  await listPaidSponsors();
  await listPaidSponsors(50);
  await listPaidSponsors('50');
  await listPaidSponsors(50.9);
  assert.equal(fake.listPaidQueries, 1);

  // Distinct limits use distinct keys and preserve limit-specific row counts.
  const two = await listPaidSponsors(2);
  const five = await listPaidSponsors(5);
  assert.equal(two.length, 2);
  assert.equal(five.length, 5);
  assert.equal(fake.listPaidQueries, 3);

  // Reset and verify maxEntries=8 LRU cap.
  setOrderServiceClientForTests(fake.client);
  const baselineQueries = fake.listPaidQueries;
  for (let limit = 1; limit <= 8; limit += 1) {
    const rows = await listPaidSponsors(limit);
    assert.equal(rows.length, limit);
  }
  assert.equal(fake.listPaidQueries - baselineQueries, 8);

  // Touch limit=1 to refresh its recency, then insert limit=9 so limit=2 (LRU) is evicted.
  await listPaidSponsors(1);
  assert.equal(fake.listPaidQueries - baselineQueries, 8, 'limit=1 should hit cache');
  const nine = await listPaidSponsors(9);
  assert.equal(nine.length, 9);
  assert.equal(fake.listPaidQueries - baselineQueries, 9, 'limit=9 should trigger 9th DB query');

  // limit=1 must remain cached, while evicted limit=2 must re-query DB.
  await listPaidSponsors(1);
  assert.equal(fake.listPaidQueries - baselineQueries, 9, 'recently used limit=1 must stay cached');
  await listPaidSponsors(2);
  assert.equal(fake.listPaidQueries - baselineQueries, 10, 'evicted LRU limit=2 must miss and re-query DB');
});

test('listPaidSponsors expires cached entries after 60s TTL', async (t) => {
  t.after(() => setOrderServiceClientForTests(null));
  let now = 1_700_000_000_000;
  t.mock.method(Date, 'now', () => now);

  const fake = createFakeSupabase({
    orders: [
      { order_no: 'ORD-1', sponsor_name: 'Alice', amount_text: '10.00', status: 'paid', paid_at: '2026-08-01T10:00:00.000Z' },
    ],
  });
  setOrderServiceClientForTests(fake.client);

  assert.equal((await listPaidSponsors(50)).length, 1);
  assert.equal(fake.listPaidQueries, 1);

  now += 59_999;
  assert.equal((await listPaidSponsors(50)).length, 1);
  assert.equal(fake.listPaidQueries, 1, 'cache should still be valid before 60_000ms');

  fake.orderRows.push({
    order_no: 'ORD-2',
    sponsor_name: 'LateExternal',
    amount_text: '15.00',
    status: 'paid',
    paid_at: '2026-08-01T10:05:00.000Z',
  });
  now += 1;
  const refreshed = await listPaidSponsors(50);
  assert.equal(fake.listPaidQueries, 2, 'cache must expire at 60_000ms');
  assert.equal(refreshed.length, 2);
});

test('listPaidSponsors never caches DB errors or rejections and allows immediate retry', async (t) => {
  t.after(() => setOrderServiceClientForTests(null));
  let attempt = 0;
  const fake = createFakeSupabase({
    orders: [
      { order_no: 'ORD-1', sponsor_name: 'Recovered', amount_text: '8.00', status: 'paid', paid_at: '2026-08-01T10:00:00.000Z' },
    ],
    async onListPaid() {
      attempt += 1;
      if (attempt === 1) return { data: null, error: { message: 'db timeout' } };
      if (attempt === 2) throw new Error('ECONNRESET');
      return undefined;
    },
  });
  setOrderServiceClientForTests(fake.client);

  await assert.rejects(
    Promise.all([listPaidSponsors(50), listPaidSponsors(50)]),
    (error) => isStorageError(error) && /db timeout/.test(error.message),
  );
  assert.equal(fake.listPaidQueries, 1);

  await assert.rejects(listPaidSponsors(50), /ECONNRESET/);
  assert.equal(fake.listPaidQueries, 2);

  const rows = await listPaidSponsors(50);
  assert.equal(fake.listPaidQueries, 3);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].sponsor_name, 'Recovered');

  // Now that the retry succeeded, subsequent call hits cache.
  assert.equal((await listPaidSponsors(50)).length, 1);
  assert.equal(fake.listPaidQueries, 3);
});

const paidTransitionCases = [
  {
    name: 'recordNotifyAndApply (Alipay notify)',
    setupOrder: () => ({
      order_no: 'YH-ALI-NOTIFY-1',
      amount_cents: 1200,
      amount_text: '12.00',
      status: 'pending',
      trade_no: null,
      channel: 'alipay',
      sponsor_name: 'AlipayNotifyDonor',
      created_at: '2026-08-01T10:00:00.000Z',
      paid_at: null,
    }),
    triggerNonPaid: () => recordNotifyAndApply({
      out_trade_no: 'YH-ALI-NOTIFY-1',
      total_amount: '99.00',
      trade_status: 'TRADE_SUCCESS',
      trade_no: '202608010001',
      seller_id: '2088000000000001',
    }),
    triggerPaid: () => recordNotifyAndApply({
      out_trade_no: 'YH-ALI-NOTIFY-1',
      total_amount: '12.00',
      trade_status: 'TRADE_SUCCESS',
      trade_no: '202608010001',
      notify_id: 'notify-ali-1',
      seller_id: '2088000000000001',
    }),
    expectedSponsor: 'AlipayNotifyDonor',
  },
  {
    name: 'applyTradeQuery (Alipay trade query)',
    setupOrder: () => ({
      order_no: 'YH-ALI-QUERY-1',
      amount_cents: 1500,
      amount_text: '15.00',
      status: 'pending',
      trade_no: null,
      channel: 'alipay',
      sponsor_name: 'AlipayQueryDonor',
      created_at: '2026-08-01T10:00:00.000Z',
      paid_at: null,
    }),
    triggerNonPaid: (order) => applyTradeQuery(order, {
      status: 'WAIT_BUYER_PAY',
      tradeNo: '202608010002',
      appId: '2021000000000001',
      sellerId: '2088000000000001',
      totalAmount: '15.00',
    }),
    triggerPaid: (order) => applyTradeQuery(order, {
      status: 'TRADE_SUCCESS',
      tradeNo: '202608010002',
      appId: '2021000000000001',
      sellerId: '2088000000000001',
      totalAmount: '15.00',
    }),
    expectedSponsor: 'AlipayQueryDonor',
  },
  {
    name: 'recordWechatNotifyAndApply (WeChat notify)',
    setupOrder: () => ({
      order_no: 'YH-WX-NOTIFY-1',
      amount_cents: 1800,
      amount_text: '18.00',
      status: 'pending',
      trade_no: null,
      channel: 'wechat',
      sponsor_name: 'WechatNotifyDonor',
      created_at: '2026-08-01T10:00:00.000Z',
      paid_at: null,
    }),
    triggerNonPaid: () => recordWechatNotifyAndApply({
      outTradeNo: 'YH-WX-NOTIFY-1',
      transactionId: '4200000001',
      amountCents: 9999,
      tradeState: 'SUCCESS',
    }),
    triggerPaid: () => recordWechatNotifyAndApply({
      outTradeNo: 'YH-WX-NOTIFY-1',
      transactionId: '4200000001',
      amountCents: 1800,
      tradeState: 'SUCCESS',
    }),
    expectedSponsor: 'WechatNotifyDonor',
  },
  {
    name: 'applyWechatTradeQuery (WeChat trade query)',
    setupOrder: () => ({
      order_no: 'YH-WX-QUERY-1',
      amount_cents: 2200,
      amount_text: '22.00',
      status: 'pending',
      trade_no: null,
      channel: 'wechat',
      sponsor_name: 'WechatQueryDonor',
      created_at: '2026-08-01T10:00:00.000Z',
      paid_at: null,
    }),
    triggerNonPaid: (order) => applyWechatTradeQuery(order, {
      trade_state: 'NOTPAY',
      transaction_id: '4200000002',
      amount: { total: 2200 },
    }),
    triggerPaid: (order) => applyWechatTradeQuery(order, {
      trade_state: 'SUCCESS',
      transaction_id: '4200000002',
      amount: { total: 2200 },
    }),
    expectedSponsor: 'WechatQueryDonor',
  },
];

for (const transition of paidTransitionCases) {
  test(`${transition.name} invalidates warm cache and prevents stale in-flight repopulation via cacheEpoch`, async (t) => {
    withAlipayEnv(t);
    t.after(() => setOrderServiceClientForTests(null));

    // Part 1: warm cache is NOT invalidated on rejected/non-paid check, IS invalidated on paid transition.
    const pendingOrder1 = transition.setupOrder();
    const fake1 = createFakeSupabase({
      orders: [
        { order_no: 'ORD-OLD', sponsor_name: 'ExistingDonor', amount_text: '5.00', status: 'paid', paid_at: '2026-08-01T08:00:00.000Z' },
        pendingOrder1,
      ],
    });
    setOrderServiceClientForTests(fake1.client);

    const warm = await listPaidSponsors(50);
    assert.deepEqual(warm.map((r) => r.sponsor_name), ['ExistingDonor']);
    assert.equal(fake1.listPaidQueries, 1);

    await transition.triggerNonPaid(pendingOrder1);
    await listPaidSponsors(50);
    assert.equal(fake1.listPaidQueries, 1, 'non-paid transition must not invalidate cache');

    await transition.triggerPaid(pendingOrder1);
    const afterPaid = await listPaidSponsors(50);
    assert.equal(fake1.listPaidQueries, 2, 'paid transition must invalidate warm cache');
    assert.ok(afterPaid.some((r) => r.sponsor_name === transition.expectedSponsor), 'fresh list must contain newly paid sponsor');

    // Part 2: slow in-flight read started BEFORE paid transition must NOT repopulate stale data
    // and must NOT hijack or delete a post-invalidation read.
    const pendingOrder2 = transition.setupOrder();
    const slowReadStarted = createDeferred();
    const slowReadGate = createDeferred();
    const freshReadStarted = createDeferred();
    const freshReadGate = createDeferred();
    const fake2 = createFakeSupabase({
      orders: [
        { order_no: 'ORD-OLD', sponsor_name: 'ExistingDonor', amount_text: '5.00', status: 'paid', paid_at: '2026-08-01T08:00:00.000Z' },
        pendingOrder2,
      ],
      async onListPaid({ queryNumber }) {
        if (queryNumber === 1) {
          // Snapshot stale rows BEFORE the paid transition occurs.
          const staleSnapshot = [{ sponsor_name: 'ExistingDonor', amount_text: '5.00', paid_at: '2026-08-01T08:00:00.000Z' }];
          slowReadStarted.resolve();
          await slowReadGate.promise;
          return { data: staleSnapshot, error: null };
        }
        if (queryNumber === 2) {
          freshReadStarted.resolve();
          await freshReadGate.promise;
          return undefined;
        }
        return undefined;
      },
    });
    setOrderServiceClientForTests(fake2.client);

    // 1. Start slow read at epoch N and wait until its DB query is actually in flight.
    const slowReadPromise = listPaidSponsors(50);
    await slowReadStarted.promise;
    assert.equal(fake2.listPaidQueries, 1);

    // 2. Paid transition completes while slow read is still in flight (bumps epoch -> N+1 and clears inFlight).
    await transition.triggerPaid(pendingOrder2);

    // 3. A reader arriving AFTER the paid transition starts a fresh DB query (epoch N+1) instead of joining the stale flight.
    const freshReadPromise = listPaidSponsors(50);
    await freshReadStarted.promise;
    assert.equal(fake2.listPaidQueries, 2, 'post-invalidation reader must not coalesce onto pre-invalidation flight');

    // 4. Slow stale read finishes FIRST — must NOT write stale rows to cache or delete freshReadPromise from inFlight.
    slowReadGate.resolve();
    const slowRows = await slowReadPromise;
    assert.deepEqual(slowRows.map((r) => r.sponsor_name), ['ExistingDonor']);

    // 5. Another concurrent reader while freshReadPromise is still in flight coalesces onto freshReadPromise.
    const coalescedFreshPromise = listPaidSponsors(50);
    await Promise.resolve();
    assert.equal(fake2.listPaidQueries, 2, 'slow stale flight cleanup must not evict newer in-flight entry');

    // 6. Fresh read finishes and populates cache with the newly paid sponsor.
    freshReadGate.resolve();
    const [freshRows, coalescedRows] = await Promise.all([freshReadPromise, coalescedFreshPromise]);
    assert.ok(freshRows.some((r) => r.sponsor_name === transition.expectedSponsor));
    assert.deepEqual(coalescedRows, freshRows);

    // 7. Subsequent read hits the fresh cache (still 2 DB queries total).
    const cachedAfter = await listPaidSponsors(50);
    assert.equal(fake2.listPaidQueries, 2);
    assert.ok(cachedAfter.some((r) => r.sponsor_name === transition.expectedSponsor));
  });
}

test('GET /api/payments/sponsors sets Cache-Control: public, max-age=15 (no stale-while-revalidate) and avoids caching errors', async (t) => {
  process.env.VERCEL = '1';
  const { default: app } = await import('../index.js');
  let failReads = false;
  const fake = createFakeSupabase({
    orders: [
      { order_no: 'ORD-HTTP-1', sponsor_name: 'RouteSponsor', amount_text: '6.66', status: 'paid', paid_at: '2026-08-01T12:00:00.000Z' },
    ],
    async onListPaid() {
      if (failReads) return { data: null, error: { message: 'storage down' } };
      return undefined;
    },
  });
  setOrderServiceClientForTests(fake.client);
  t.after(() => setOrderServiceClientForTests(null));

  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); server.closeAllConnections(); });
  const base = `http://127.0.0.1:${server.address().port}`;

  const res1 = await fetch(`${base}/api/payments/sponsors`);
  assert.equal(res1.status, 200);
  assert.equal(res1.headers.get('cache-control'), 'public, max-age=15');
  assert.doesNotMatch(res1.headers.get('cache-control') || '', /stale-while-revalidate/i);
  const body1 = await res1.json();
  assert.deepEqual(body1, {
    ok: true,
    sponsors: [{ name: 'RouteSponsor', amount: '6.66', paidAt: '2026-08-01T12:00:00.000Z' }],
  });

  const res2 = await fetch(`${base}/api/payments/sponsors`);
  assert.equal(res2.status, 200);
  assert.equal(res2.headers.get('cache-control'), 'public, max-age=15');
  assert.equal(fake.listPaidQueries, 1, 'second HTTP request should be served from in-memory sponsors cache');

  // Verify error path does NOT advertise public cacheability.
  failReads = true;
  setOrderServiceClientForTests(fake.client);
  const errRes = await fetch(`${base}/api/payments/sponsors`);
  assert.equal(errRes.status, 503);
  assert.equal(errRes.headers.get('cache-control'), null);
});
