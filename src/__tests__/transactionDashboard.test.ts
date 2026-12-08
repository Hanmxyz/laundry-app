/**
 * Transaction DASHBOARD builder — unit gate (Android: "Data Transaksi").
 *
 * These tests touch NO database and NO HTTP: they hand the pure builder the
 * rows a repository would load and assert the arithmetic the shop owner reads
 * off the screen. That is deliberate — the numbers on this screen are the ones
 * people argue about, so the rules (voided notas count for nothing, piutang is
 * only the positive remainder, expenses come off net profit, buckets are
 * anchored at the period start) are pinned here, not in a fixture that needs a
 * seeded MariaDB to run.
 *
 * The money fixture below is one coherent shop day:
 *
 *   PAGI  98.000 CASH  (paid in full)
 *   SORE  50.000 total, 20.000 CASH paid, 30.000 piutang
 *   MALAM 106.000 QRIS (paid in full)
 *   MALAM 52.000 total, 30.000 CASH paid, 22.000 piutang
 *   VOID  25.000 CASH  — must reach no column and no list
 *
 *   cash 148.000 + qris 106.000 + piutang 52.000 = billed 306.000
 */
import { describe, expect, it } from 'vitest';

import {
  buildTransactionDashboard,
  TransactionDashboardInput,
  TransactionDashboardOrderInput,
  TransactionDashboardShiftInput,
  bucketLabel,
  countDaysInclusive,
  parseDateOnly,
} from '../domain/reports/transactionDashboard';
import { parseTransactionDashboardQuery } from '../domain/reports/validation';
import { ValidationError } from '../config/errors';

const PAGI: TransactionDashboardShiftInput = {
  id: 424,
  name: 'PAGI',
  startTime: '08:00',
  endTime: '16:00',
  isActive: true,
};
const SORE: TransactionDashboardShiftInput = {
  id: 425,
  name: 'SORE',
  startTime: '16:00',
  endTime: '22:00',
  isActive: true,
};
const MALAM: TransactionDashboardShiftInput = {
  id: 426,
  name: 'MALAM',
  startTime: '22:00',
  endTime: '08:00',
  isActive: true,
};

let nextOrderId = 1;

/**
 * One nota. `total` is split into a CASH payment plus the piutang unless
 * `payments` is given explicitly, which is how the real ledger looks: paid now
 * plus a balance carried on the nota.
 */
function order(
  overrides: Partial<TransactionDashboardOrderInput> & { businessDate: string; total: string }
): TransactionDashboardOrderInput {
  const id = overrides.id ?? nextOrderId++;
  const totalCents = Math.round(Number(overrides.total) * 100);
  const balanceCents = Math.round(Number(overrides.balance ?? '0') * 100);
  const paidCents = totalCents - balanceCents;
  return {
    id,
    code: overrides.code ?? `IST-${overrides.businessDate.replace(/-/g, '')}-${String(id).padStart(3, '0')}`,
    businessDate: overrides.businessDate,
    dailySeq: overrides.dailySeq ?? id,
    shiftId: overrides.shiftId ?? PAGI.id,
    // `null` is a MEANINGFUL override here (walk-in nota), so only `undefined`
    // falls back to the default customer.
    customerName: overrides.customerName === undefined ? 'Budi' : overrides.customerName,
    total: overrides.total,
    paidAmount: overrides.paidAmount ?? (paidCents / 100).toFixed(2),
    balance: overrides.balance ?? '0.00',
    status: overrides.status ?? 'PICKED_UP',
    voided: overrides.voided ?? false,
    payments:
      overrides.payments ??
      (paidCents === 0 ? [] : [{ method: 'CASH', amount: (paidCents / 100).toFixed(2) }]),
  };
}

function input(
  orders: TransactionDashboardOrderInput[],
  overrides: Partial<Omit<TransactionDashboardInput, 'period'>> & {
    period?: Partial<TransactionDashboardInput['period']>;
  } = {}
): TransactionDashboardInput {
  const { period, ...rest } = overrides;
  return {
    branch: { id: 2, name: 'Istiqomah' },
    period: { from: '2026-11-01', to: '2026-11-30', bucketDays: 7, limit: 50, includeVoided: false, ...period },
    orders,
    shifts: [PAGI, SORE, MALAM],
    expenses: [],
    ...rest,
  };
}

/** The fixture day described in the file header, all on 2026-11-05. */
function moneyFixture(): TransactionDashboardOrderInput[] {
  return [
    order({
      id: 1,
      businessDate: '2026-11-05',
      total: '98000.00',
      shiftId: PAGI.id,
      dailySeq: 1,
    }),
    order({
      id: 2,
      businessDate: '2026-11-05',
      total: '50000.00',
      balance: '30000.00',
      shiftId: SORE.id,
      dailySeq: 2,
    }),
    order({
      id: 3,
      businessDate: '2026-11-05',
      total: '106000.00',
      shiftId: MALAM.id,
      dailySeq: 3,
      payments: [{ method: 'QRIS', amount: '106000.00' }],
    }),
    order({
      id: 4,
      businessDate: '2026-11-05',
      total: '52000.00',
      balance: '22000.00',
      shiftId: MALAM.id,
      dailySeq: 4,
    }),
    // Voided: the cash was handed back, so this nota contributes to NOTHING.
    order({
      id: 5,
      businessDate: '2026-11-05',
      total: '25000.00',
      shiftId: PAGI.id,
      dailySeq: 5,
      voided: true,
    }),
  ];
}

describe('transaction dashboard — money columns', () => {
  it('separates money received (cash/qris) from revenue billed', () => {
    const dashboard = buildTransactionDashboard(input(moneyFixture()));

    expect(dashboard.summary.cash).toBe('148000.00');
    expect(dashboard.summary.qris).toBe('106000.00');
    expect(dashboard.summary.billed).toBe('306000.00');
    // 4 notas counted; the voided one is not a nota the owner earned on.
    expect(dashboard.summary.orderCount).toBe(4);
  });

  it('counts piutang only when the balance is positive, and counts those notas', () => {
    const dashboard = buildTransactionDashboard(input(moneyFixture()));

    expect(dashboard.summary.receivable).toEqual({ amount: '52000.00', orderCount: 2 });
  });

  it('holds the invariant billed == cash + qris + receivable', () => {
    const { summary } = buildTransactionDashboard(input(moneyFixture()));
    const cents = (value: string) => Math.round(Number(value) * 100);

    expect(cents(summary.billed)).toBe(
      cents(summary.cash) + cents(summary.qris) + cents(summary.receivable.amount)
    );
  });

  it('subtracts ACTIVE expenses inside the range from net profit', () => {
    const dashboard = buildTransactionDashboard(
      input(moneyFixture(), {
        expenses: [
          { amount: '12000.00', businessDate: '2026-11-05' },
          { amount: '3000.00', businessDate: '2026-11-30' },
          // Outside the period: the repository filters in SQL, the builder
          // filters again because it defines the period.
          { amount: '999000.00', businessDate: '2026-12-01' },
        ],
      })
    );

    expect(dashboard.summary.expenses).toBe('15000.00');
    // 148000 cash + 106000 qris - 15000 expenses. Piutang is NOT income yet.
    expect(dashboard.summary.netProfit).toBe('239000.00');
  });

  it('excludes voided notas from every column and from the list', () => {
    const dashboard = buildTransactionDashboard(input(moneyFixture()));

    expect(dashboard.orders.items.map((item) => item.id)).not.toContain(5);
    expect(dashboard.orders.total).toBe(4);
    // The voided 25.000 CASH would have made cash 173.000.
    expect(dashboard.summary.cash).not.toBe('173000.00');
    expect(dashboard.shifts.find((shift) => shift.id === PAGI.id)?.total).toBe('98000.00');
  });

  it('hides a voided nota by default while still reporting it in orders.voided', () => {
    const dashboard = buildTransactionDashboard(input(moneyFixture()));

    expect(dashboard.period.includeVoided).toBe(false);
    expect(dashboard.orders.items.map((item) => item.id)).not.toContain(5);
    // Nothing on the list is flagged: the default read is the clean one.
    expect(dashboard.orders.items.every((item) => item.voided === false)).toBe(true);
    // `total` follows the list, `voided` is the period count either way.
    expect(dashboard.orders.total).toBe(4);
    expect(dashboard.orders.voided).toBe(1);
    expect(dashboard.summary.orderCount).toBe(4);
    // The voided 25.000 is not in any column.
    expect(dashboard.summary.cash).toBe('148000.00');
    expect(dashboard.summary.billed).toBe('306000.00');
  });

  it('lists voided notas when includeVoided is true without moving a single figure', () => {
    const without = buildTransactionDashboard(input(moneyFixture()));
    const withVoided = buildTransactionDashboard(
      input(moneyFixture(), { period: { includeVoided: true } })
    );

    expect(withVoided.period.includeVoided).toBe(true);

    // The cancelled nota is now visible, flagged, and part of the list count.
    const voidedItem = withVoided.orders.items.find((item) => item.id === 5);
    expect(voidedItem).toBeDefined();
    expect(voidedItem?.voided).toBe(true);
    expect(voidedItem?.total).toBe('25000.00');
    expect(withVoided.orders.items).toHaveLength(5);
    expect(withVoided.orders.total).toBe(5);
    expect(withVoided.orders.voided).toBe(1);

    // The invariant: the flag widens the LIST and nothing else. Asserting against
    // the flag-off answer keeps the promise explicit instead of hardcoded.
    expect(withVoided.summary).toEqual(without.summary);
    expect(withVoided.chart).toEqual(without.chart);
    expect(withVoided.shifts).toEqual(without.shifts);
    expect(withVoided.orders.voided).toBe(without.orders.voided);
    // The non-voided rows are unchanged too, only the extra one joined.
    expect(withVoided.orders.items.filter((item) => !item.voided)).toEqual(without.orders.items);
  });
});

describe('transaction dashboard — chart buckets', () => {
  it('slices the period in bucketDays groups anchored at from, with a short tail', () => {
    const dashboard = buildTransactionDashboard(
      input([], { period: { from: '2026-11-01', to: '2026-11-17', bucketDays: 7, limit: 50 } })
    );

    expect(dashboard.chart.buckets).toHaveLength(3);
    expect(dashboard.chart.buckets.map((bucket) => [bucket.start, bucket.end])).toEqual([
      ['2026-11-01', '2026-11-07'],
      ['2026-11-08', '2026-11-14'],
      // 15..17 only: the tail bucket is clipped at `to`, never padded.
      ['2026-11-15', '2026-11-17'],
    ]);
    expect(dashboard.chart.buckets.map((bucket) => bucket.index)).toEqual([0, 1, 2]);
    expect(dashboard.period.days).toBe(17);
  });

  it('labels buckets in Indonesian, crossing a month when the slice does', () => {
    const crossMonth = buildTransactionDashboard(
      input([], { period: { from: '2026-11-29', to: '2026-12-05', bucketDays: 7, limit: 50 } })
    );
    expect(crossMonth.chart.buckets.map((bucket) => bucket.label)).toEqual(['29 Nov-5 Des']);

    const sameMonth = buildTransactionDashboard(
      input([], { period: { from: '2026-11-01', to: '2026-11-07', bucketDays: 7, limit: 50 } })
    );
    expect(sameMonth.chart.buckets.map((bucket) => bucket.label)).toEqual(['1-7 Nov']);

    const singleDay = buildTransactionDashboard(
      input([], { period: { from: '2026-12-05', to: '2026-12-05', bucketDays: 7, limit: 50 } })
    );
    expect(singleDay.chart.buckets.map((bucket) => bucket.label)).toEqual(['5 Des']);

    // Month abbreviations are the only Indonesian copy in this module.
    expect(bucketLabel(parseDateOnly('2026-08-01')!, parseDateOnly('2026-08-31')!)).toBe('1-31 Agu');
  });

  it('puts every shift in every bucket, zeros included, in legend order', () => {
    const dashboard = buildTransactionDashboard(input(moneyFixture()));
    const [firstBucket] = dashboard.chart.buckets;

    expect(firstBucket.segments.map((segment) => segment.name)).toEqual(['PAGI', 'SORE', 'MALAM']);
    expect(firstBucket.segments.map((segment) => segment.shiftId)).toEqual([PAGI.id, SORE.id, MALAM.id]);
    expect(firstBucket.segments.map((segment) => segment.total)).toEqual([
      '98000.00',
      '50000.00',
      '158000.00',
    ]);
  });

  it('reports each bucket total as the sum of its segments, and the tallest as maxTotal', () => {
    const dashboard = buildTransactionDashboard(
      input([
        ...moneyFixture(),
        order({ id: 6, businessDate: '2026-11-20', total: '400000.00', shiftId: PAGI.id, dailySeq: 1 }),
      ])
    );

    for (const bucket of dashboard.chart.buckets) {
      const sum = bucket.segments.reduce((total, segment) => total + Math.round(Number(segment.total) * 100), 0);
      expect(Math.round(Number(bucket.total) * 100)).toBe(sum);
    }

    const totals = dashboard.chart.buckets.map((bucket) => Number(bucket.total));
    expect(dashboard.chart.maxTotal).toBe(Math.max(...totals).toFixed(2));
    // 306.000 in 1-7 Nov vs 400.000 in 15-21 Nov.
    expect(dashboard.chart.maxTotal).toBe('400000.00');
    // Every rupiah billed lands in exactly one bucket.
    const charted = totals.reduce((sum, value) => sum + value, 0);
    expect(charted).toBe(Number(dashboard.summary.billed));
  });

  it('groups a 61-day period into 9 buckets ending on a short 27-31 Des slice', () => {
    const dashboard = buildTransactionDashboard(
      input([], { period: { from: '2026-11-01', to: '2026-12-31', bucketDays: 7, limit: 50 } })
    );

    expect(dashboard.chart.buckets.map((bucket) => bucket.label)).toEqual([
      '1-7 Nov',
      '8-14 Nov',
      '15-21 Nov',
      '22-28 Nov',
      '29 Nov-5 Des',
      '6-12 Des',
      '13-19 Des',
      '20-26 Des',
      '27-31 Des',
    ]);
    expect(countDaysInclusive('2026-11-01', '2026-12-31')).toBe(61);
  });
});

describe('transaction dashboard — shift legend', () => {
  it('lists shifts by wall-clock start and totals the whole period', () => {
    const dashboard = buildTransactionDashboard(input(moneyFixture()));

    expect(dashboard.shifts.map((shift) => shift.name)).toEqual(['PAGI', 'SORE', 'MALAM']);
    expect(dashboard.shifts.map((shift) => shift.total)).toEqual([
      '98000.00',
      '50000.00',
      '158000.00',
    ]);
  });

  it('keeps an inactive shift that still carries sales and drops one that does not', () => {
    const dashboard = buildTransactionDashboard(
      input(moneyFixture(), {
        shifts: [
          { ...PAGI, isActive: false }, // inactive but used -> must stay visible
          SORE,
          { ...MALAM, isActive: true },
          { id: 999, name: 'SIANG', startTime: '12:00', endTime: '14:00', isActive: false },
        ],
      })
    );

    expect(dashboard.shifts.map((shift) => shift.id)).toEqual([PAGI.id, SORE.id, MALAM.id]);
    expect(dashboard.shifts.map((shift) => shift.id)).not.toContain(999);
  });

  it('drops empty templates from the consolidated legend instead of listing every branch shift plan', () => {
    // Consolidated mode loads the UNION of every branch's templates, so
    // "isActive" stops meaning anything: three branches contribute three
    // PAGI/SORE/MALAM sets plus whatever a smoke test left behind, and the
    // owner's chart would end up with a dozen series it cannot tell apart.
    // Only a template that actually earned money is a series there.
    const dashboard = buildTransactionDashboard(
      input(moneyFixture(), {
        branch: null,
        shifts: [
          { ...PAGI, isActive: true },
          { ...SORE, isActive: true },
          { ...MALAM, isActive: true },
          // Another branch's identical shift plan: active, but zero revenue.
          { id: 427, name: 'PAGI', startTime: '08:00', endTime: '16:00', isActive: true },
          // A leftover fixture template that happens to be active.
          { id: 30, name: 'Shift B mx2wkls8bbo8', startTime: '00:00', endTime: '23:59', isActive: true },
        ],
      })
    );

    expect(dashboard.branch).toBeNull();
    expect(dashboard.shifts.map((shift) => shift.name)).toEqual(['PAGI', 'SORE', 'MALAM']);
    // The chart series must follow the same list, or the client would draw a
    // bar for a shift it has no legend colour for.
    for (const bucket of dashboard.chart.buckets) {
      expect(bucket.segments.map((segment) => segment.name)).toEqual(['PAGI', 'SORE', 'MALAM']);
    }
  });

  it('still lists a branch shift plan with zeros, because a dead shift is the news', () => {
    // The opposite rule, on purpose: inside ONE branch the owner is comparing
    // shifts against each other, and an active shift that sold nothing today is
    // exactly what he opened the screen to see.
    const dashboard = buildTransactionDashboard(
      input([order({ id: 1, businessDate: '2026-11-05', total: '10000.00', shiftId: PAGI.id })])
    );

    expect(dashboard.shifts.map((shift) => shift.total)).toEqual(['10000.00', '0.00', '0.00']);
  });
});

describe('transaction dashboard — nota list', () => {
  it('sorts newest first: business date desc, then the daily sequence desc', () => {
    const dashboard = buildTransactionDashboard(
      input([
        order({ id: 1, businessDate: '2026-11-04', total: '10000.00', dailySeq: 7 }),
        order({ id: 2, businessDate: '2026-11-05', total: '10000.00', dailySeq: 2 }),
        order({ id: 3, businessDate: '2026-11-05', total: '10000.00', dailySeq: 9 }),
        order({ id: 4, businessDate: '2026-11-03', total: '10000.00', dailySeq: 1 }),
      ])
    );

    expect(dashboard.orders.items.map((item) => item.id)).toEqual([3, 2, 1, 4]);
  });

  it('truncates items by limit while still reporting the real nota count', () => {
    const dashboard = buildTransactionDashboard(
      input(moneyFixture(), { period: { from: '2026-11-01', to: '2026-11-30', bucketDays: 7, limit: 2 } })
    );

    expect(dashboard.orders.total).toBe(4);
    expect(dashboard.orders.returned).toBe(2);
    expect(dashboard.orders.items).toHaveLength(2);
    // The two newest of the fixture day: dailySeq 4 then 3.
    expect(dashboard.orders.items.map((item) => item.id)).toEqual([4, 3]);
  });

  it('describes a row the way the screen draws it', () => {
    const dashboard = buildTransactionDashboard(
      input(
        [
          order({
            id: 7,
            code: 'IST-20261205-005',
            businessDate: '2026-12-05',
            total: '98000.00',
            shiftId: MALAM.id,
            customerName: null,
            status: 'PICKED_UP',
            payments: [
              { method: 'QRIS', amount: '48000.00' },
              { method: 'CASH', amount: '50000.00' },
              { method: 'CASH', amount: '0.00' },
            ],
          }),
        ],
        { period: { from: '2026-12-01', to: '2026-12-31', bucketDays: 7, limit: 50 } }
      )
    );

    expect(dashboard.orders.items[0]).toEqual({
      id: 7,
      code: 'IST-20261205-005',
      businessDate: '2026-12-05',
      shiftName: 'MALAM',
      // No customer on the nota -> the dash the screen prints.
      customerName: '-',
      total: '98000.00',
      paidAmount: '98000.00',
      balance: '0.00',
      status: 'PICKED_UP',
      voided: false,
      // Distinct, alphabetical, and a duplicate CASH row collapses.
      paymentMethods: ['CASH', 'QRIS'],
    });
  });
});

describe('transaction dashboard — query validation', () => {
  it('defaults to the current Jakarta month when neither range nor preset is sent', () => {
    expect(parseTransactionDashboardQuery({}, '2026-12-07')).toEqual({
      from: '2026-12-01',
      to: '2026-12-31',
      bucketDays: 7,
      limit: 50,
      includeVoided: false,
    });
  });

  it('accepts includeVoided as true/1/false/0 and refuses anything else', () => {
    // Default: the clean read, exactly what the screen showed before the flag.
    expect(parseTransactionDashboardQuery({}, '2026-12-07').includeVoided).toBe(false);

    for (const value of ['true', '1', 'TRUE', ' true ']) {
      expect(parseTransactionDashboardQuery({ includeVoided: value }, '2026-12-07').includeVoided).toBe(true);
    }
    for (const value of ['false', '0', 'False']) {
      expect(parseTransactionDashboardQuery({ includeVoided: value }, '2026-12-07').includeVoided).toBe(false);
    }

    // A spelled-out "yes" is refused rather than coerced to false, which would
    // silently hide the cancelled notas the caller asked for.
    expect(() => parseTransactionDashboardQuery({ includeVoided: 'yes' }, '2026-12-07')).toThrow(
      /includeVoided must be true, 1, false or 0/
    );
    expect(() => parseTransactionDashboardQuery({ includeVoided: '2' }, '2026-12-07')).toThrow(ValidationError);
  });

  it('resolves presets inclusively and in Jakarta terms', () => {
    expect(parseTransactionDashboardQuery({ preset: 'today' }, '2026-12-07')).toMatchObject({
      from: '2026-12-07',
      to: '2026-12-07',
    });
    expect(parseTransactionDashboardQuery({ preset: '7d' }, '2026-12-07')).toMatchObject({
      from: '2026-12-01',
      to: '2026-12-07',
    });
    expect(parseTransactionDashboardQuery({ preset: '30d' }, '2026-12-07')).toMatchObject({
      from: '2026-11-08',
      to: '2026-12-07',
    });
    // February is the month that proves the last day is computed, not assumed.
    expect(parseTransactionDashboardQuery({ preset: 'month' }, '2026-02-10')).toMatchObject({
      from: '2026-02-01',
      to: '2026-02-28',
    });
  });

  it('refuses a preset combined with an explicit range', () => {
    expect(() =>
      parseTransactionDashboardQuery({ preset: '7d', from: '2026-11-01', to: '2026-11-07' }, '2026-12-07')
    ).toThrow(ValidationError);
  });

  it('refuses an inverted range and a non-calendar date', () => {
    expect(() =>
      parseTransactionDashboardQuery({ from: '2026-12-31', to: '2026-12-01' }, '2026-12-07')
    ).toThrow(/later than/);
    expect(() => parseTransactionDashboardQuery({ from: '2026-13-01', to: '2026-12-31' }, '2026-12-07')).toThrow(
      ValidationError
    );
    expect(() => parseTransactionDashboardQuery({ from: '2026-02-30' }, '2026-12-07')).toThrow(ValidationError);
  });

  it('refuses a range longer than 366 days', () => {
    expect(() =>
      parseTransactionDashboardQuery({ from: '2026-01-01', to: '2027-01-05' }, '2026-12-07')
    ).toThrow('report range cannot exceed 366 days');
  });

  it('refuses out-of-range bucketDays and limit', () => {
    expect(() => parseTransactionDashboardQuery({ bucketDays: '0' }, '2026-12-07')).toThrow(/bucketDays/);
    expect(() => parseTransactionDashboardQuery({ bucketDays: '32' }, '2026-12-07')).toThrow(/bucketDays/);
    expect(() => parseTransactionDashboardQuery({ bucketDays: '7.5' }, '2026-12-07')).toThrow(/bucketDays/);
    expect(() => parseTransactionDashboardQuery({ limit: '501' }, '2026-12-07')).toThrow(/limit/);
    expect(() => parseTransactionDashboardQuery({ limit: 'abc' }, '2026-12-07')).toThrow(/limit/);
  });
});
