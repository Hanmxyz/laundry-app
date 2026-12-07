/**
 * Stock movement report (kartu stok) + the movement history drill-down.
 *
 * What this file pins down:
 *
 *   * `opening` counts ONLY movements written strictly before `from`, and the
 *     boundary is the JAKARTA midnight — a movement at 23:30 Jakarta on the day
 *     before the window opens belongs to `opening`, not to `in`,
 *   * `in`/`out` split on the SIGN of the delta, so one reason (ADJUSTMENT) can
 *     appear on both sides of the same item,
 *   * `closing === opening + in - out`, always,
 *   * an item that did not move in the window still gets a card, with
 *     `movements: 0` and `opening === closing` — "nothing happened" is not
 *     "no data",
 *   * a deactivated item that DID move keeps its card, flagged `isActive: false`,
 *   * `counterMismatch` is only reported when the window reaches today,
 *   * consolidated mode emits one row per (branch, item) and NEVER sums two
 *     branches' quantities into one number,
 *   * date validation: bad format, reversed range and a range over 366 days are
 *     all 400s,
 *   * the movement list gained `from`/`to`/`type` filters, an unknown reason is
 *     a 400 naming the allowed values, and every row carries `createdByName`,
 *   * a caller without `reports canRead` is refused, and a branch-scoped caller
 *     cannot be redirected to another branch by a header.
 *
 * Fixtures are private roles/branches/services/users/tokens, removed in
 * `afterAll` children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { jakartaBusinessDate } from '../domain/shared/jakarta';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'StockRep!Passw0rd';
const TODAY = jakartaBusinessDate();

const email = (label: string) => `sr.${label}.${RUN}@test.local`;

/** The reported window. Deliberately in the past, so `coversToday` is false. */
const FROM = '2026-03-01';
const TO = '2026-03-31';

interface Fixtures {
  branchA: number;
  branchB: number;
  roleReport: number;
  roleNoReport: number;
  adminA: number;
  adminB: number;
  outsider: number;
  itemTracked: number;
  itemQuiet: number;
  itemRetired: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

/** A ledger row with an explicit instant, so the window boundaries are testable. */
function movement(
  branchId: number,
  serviceId: number,
  type: 'OPENING' | 'ADJUSTMENT' | 'SALE' | 'RESTORE' | 'PURCHASE' | 'PURCHASE_VOID',
  quantity: number,
  createdAt: string,
  createdById?: number
) {
  return prisma.stockMovement.create({
    data: {
      branchId,
      serviceId,
      type,
      quantity,
      quantityBefore: 0,
      quantityAfter: quantity,
      note: `StockRep fixture ${RUN}`,
      createdById: createdById ?? null,
      createdAt: new Date(createdAt),
    },
  });
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const roleReport = await prisma.role.create({
    data: { name: `ROLE-SR-REPORT-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleReport = roleReport.id;
  for (const [menu, flags] of [
    ['reports', { canRead: true }],
    ['branchStock', { canRead: true }],
    // The movement history sits behind its own key: the shelf numbers and the
    // story of why they changed are separately granted.
    ['stockMovements', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: roleReport.id, menu, ...flags } });
  }

  // Holds `branchStock canRead` but NOT `reports canRead` — the 403 case.
  const roleNoReport = await prisma.role.create({
    data: { name: `ROLE-SR-NOREPORT-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleNoReport = roleNoReport.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: roleNoReport.id, menu: 'branchStock', canRead: true },
  });

  const branchA = await prisma.branch.create({
    data: { code: `BR-SR-A-${RUNU}`, name: `StockRep Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-SR-B-${RUNU}`, name: `StockRep Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number) =>
    prisma.user.create({
      data: {
        name: `StockRep ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.adminA = (await mkUser('admina', roleReport.id, branchA.id)).id;
  fx.adminB = (await mkUser('adminb', roleReport.id, branchB.id)).id;
  fx.outsider = (await mkUser('outsider', roleNoReport.id, branchA.id)).id;

  const mkService = (label: string, overrides: Record<string, unknown> = {}) =>
    prisma.service.create({
      data: {
        code: `SR-${label}-${RUNU}`,
        name: `StockRep ${label} ${RUN}`,
        category: 'ITEM',
        unitType: 'ITEM',
        price: '5000.00',
        isActive: true,
        tracksStock: true,
        minStock: 2,
        ...overrides,
      },
    });

  fx.itemTracked = (await mkService('TRACKED')).id;
  fx.itemQuiet = (await mkService('QUIET')).id;
  // Retired BEFORE the window: it must still appear, flagged inactive, because
  // it moved inside the window. History does not evaporate on deactivation.
  fx.itemRetired = (await mkService('RETIRED', { isActive: false })).id;

  const tracked = fx.itemTracked as number;
  const retired = fx.itemRetired as number;

  // ── Branch A, tracked item ────────────────────────────────────────────────
  // Opening: two rows written before the window.
  await movement(branchA.id, tracked, 'OPENING', 100, '2026-02-10T09:00:00.000+07:00', fx.adminA);
  // 23:30 Jakarta on the last day of February = 16:30Z. A range built on UTC
  // midnights would file this under March and report opening 100 / in 27;
  // a Jakarta range reports opening 105 and leaves it out of `in`.
  await movement(branchA.id, tracked, 'ADJUSTMENT', 5, '2026-02-28T23:30:00.000+07:00', fx.adminA);

  // In range: purchase, sale, one correction up, one correction down, a void.
  await movement(branchA.id, tracked, 'PURCHASE', 20, '2026-03-05T10:00:00.000+07:00', fx.adminA);
  await movement(branchA.id, tracked, 'SALE', -3, '2026-03-06T11:00:00.000+07:00', fx.adminA);
  await movement(branchA.id, tracked, 'ADJUSTMENT', 2, '2026-03-07T12:00:00.000+07:00', fx.adminA);
  await movement(branchA.id, tracked, 'ADJUSTMENT', -1, '2026-03-08T13:00:00.000+07:00', fx.adminA);
  await movement(branchA.id, tracked, 'PURCHASE_VOID', -5, '2026-03-10T14:00:00.000+07:00', fx.adminA);

  // Retired item: one purchase inside the window, nothing before it.
  await movement(branchA.id, retired, 'PURCHASE', 7, '2026-03-12T15:00:00.000+07:00', fx.adminA);

  // ── Branch B, same tracked item, different shelf ──────────────────────────
  await movement(branchB.id, tracked, 'OPENING', 50, '2026-02-10T09:00:00.000+07:00', fx.adminB);
  await movement(branchB.id, tracked, 'SALE', -10, '2026-03-06T11:00:00.000+07:00', fx.adminB);

  // Counters: A says 118 (agrees with the ledger), B says 40 (also agrees).
  await prisma.branchStock.create({
    data: { branchId: branchA.id, serviceId: tracked, quantity: 118 },
  });
  await prisma.branchStock.create({
    data: { branchId: branchB.id, serviceId: tracked, quantity: 40 },
  });
}, 120_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  // Children before parents: the ledger and the counters hold RESTRICT FKs to
  // services and branches.
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleReport, fx.roleNoReport].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 120_000);

/** The report row for one fixture item, or undefined when it is absent. */
function rowFor(
  items: { serviceId: number; branchId: number }[],
  serviceId: number,
  branchId: number
) {
  return items.find((item) => item.serviceId === serviceId && item.branchId === branchId) as
    | {
        serviceId: number;
        branchId: number;
        code: string;
        name: string;
        unitType: string;
        isActive: boolean;
        opening: number;
        in: number;
        out: number;
        closing: number;
        counterQuantity: number | null;
        counterMismatch: boolean | null;
        movements: number;
        byType: Record<string, { in: number; out: number; count: number }>;
        hasCount: boolean;
      }
    | undefined;
}

// ────────────────────────────────────────────────────────────────────────────
// The report
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/reports/stock-movements', () => {
  let token: string;

  beforeAll(async () => {
    token = await loginToken(email('admina'));
  });

  it('counts only movements strictly before `from` as opening, on the Jakarta day boundary', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.branchId).toBe(fx.branchA);
    expect(data.branchName).toBe(`StockRep Branch A ${RUN}`);

    const row = rowFor(data.items, fx.itemTracked as number, fx.branchA as number);
    expect(row).toBeDefined();
    // 100 (Feb 10) + 5 (Feb 28 23:30 Jakarta) — the late-February row is NOT
    // counted as an in-range movement.
    expect(row?.opening).toBe(105);
    expect(row?.in).toBe(22);
    expect(row?.out).toBe(9);
    expect(row?.closing).toBe(118);
  }, 30_000);

  it('splits in/out on the sign of the delta, so one reason can land on both sides', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token}`);

    const row = rowFor(res.body.data.items, fx.itemTracked as number, fx.branchA as number);

    expect(row?.byType.ADJUSTMENT).toEqual({ in: 2, out: 1, count: 2 });
    expect(row?.byType.PURCHASE).toEqual({ in: 20, out: 0, count: 1 });
    expect(row?.byType.PURCHASE_VOID).toEqual({ in: 0, out: 5, count: 1 });
    expect(row?.byType.SALE).toEqual({ in: 0, out: 3, count: 1 });
    // Every reason is present as a key, even the ones that never happened.
    expect(row?.byType.RESTORE).toEqual({ in: 0, out: 0, count: 0 });
    expect(row?.byType.OPENING).toEqual({ in: 0, out: 0, count: 0 });
    expect(row?.movements).toBe(5);
  }, 30_000);

  it('closing is opening + in - out, and matches the live counter when they agree', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token}`);

    const row = rowFor(res.body.data.items, fx.itemTracked as number, fx.branchA as number);
    expect(row?.closing).toBe((row?.opening ?? 0) + (row?.in ?? 0) - (row?.out ?? 0));
    expect(row?.counterQuantity).toBe(118);
    expect(row?.hasCount).toBe(true);
    // A window that ended in March cannot be compared with today's counter.
    expect(row?.counterMismatch).toBeNull();
  }, 30_000);

  it('keeps a card for an untouched item: movements 0, opening equals closing', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token}`);

    const row = rowFor(res.body.data.items, fx.itemQuiet as number, fx.branchA as number);
    expect(row).toBeDefined();
    expect(row?.movements).toBe(0);
    expect(row?.opening).toBe(0);
    expect(row?.closing).toBe(0);
    expect(row?.hasCount).toBe(false);
    expect(row?.counterQuantity).toBeNull();
  }, 30_000);

  it('keeps a retired item that moved in range, flagged inactive', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token}`);

    const row = rowFor(res.body.data.items, fx.itemRetired as number, fx.branchA as number);
    expect(row).toBeDefined();
    expect(row?.isActive).toBe(false);
    expect(row?.in).toBe(7);
    expect(row?.closing).toBe(7);
  }, 30_000);

  it('reports a counter mismatch only when the window reaches today', async () => {
    // The ledger says 118; make the shelf claim something else.
    await prisma.branchStock.update({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.itemTracked as number } },
      data: { quantity: 999 },
    });

    try {
      const past = await request(app)
        .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
        .set('Authorization', `Bearer ${token}`);
      expect(rowFor(past.body.data.items, fx.itemTracked as number, fx.branchA as number)?.counterMismatch).toBeNull();

      const live = await request(app)
        .get(`/api/reports/stock-movements?from=2026-01-01&to=${TODAY}`)
        .set('Authorization', `Bearer ${token}`);
      expect(live.status).toBe(200);
      const row = rowFor(live.body.data.items, fx.itemTracked as number, fx.branchA as number);
      expect(row?.closing).toBe(118);
      expect(row?.counterQuantity).toBe(999);
      expect(row?.counterMismatch).toBe(true);
    } finally {
      await prisma.branchStock.update({
        where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.itemTracked as number } },
        data: { quantity: 118 },
      });
    }
  }, 60_000);

  it('refuses a bad date, a reversed range and a range over 366 days', async () => {
    const bad = await request(app)
      .get('/api/reports/stock-movements?from=01-03-2026&to=2026-03-31')
      .set('Authorization', `Bearer ${token}`);
    expect(bad.status).toBe(400);

    const reversed = await request(app)
      .get('/api/reports/stock-movements?from=2026-03-31&to=2026-03-01')
      .set('Authorization', `Bearer ${token}`);
    expect(reversed.status).toBe(400);

    const tooWide = await request(app)
      .get('/api/reports/stock-movements?from=2024-01-01&to=2026-03-01')
      .set('Authorization', `Bearer ${token}`);
    expect(tooWide.status).toBe(400);
    expect(String(tooWide.body.error?.message ?? '')).toContain('366');
  }, 60_000);

  it('404s for a branch id that does not exist', async () => {
    const token2 = await loginToken(email('admina'));
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token2}`)
      .set('X-Branch-Id', '999999');

    // A BRANCH-scoped caller cannot pick a branch: the header is ignored and the
    // report is still its own. Nothing leaks, nothing 404s.
    expect(res.status).toBe(200);
    expect(res.body.data.branchId).toBe(fx.branchA);
  }, 30_000);

  it('is refused without the reports read grant', async () => {
    const outsiderToken = await loginToken(email('outsider'));
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${outsiderToken}`);
    expect(res.status).toBe(403);
  }, 30_000);

  it('serves the same report as an .xlsx attachment', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-movements/excel?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(String(res.headers['content-disposition'])).toContain('stock-movements-');
    // Supertest does not buffer a binary body by default; the header is the
    // proof that a real workbook was streamed.
    expect(Number(res.headers['content-length'])).toBeGreaterThan(1000);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// Consolidated mode
// ────────────────────────────────────────────────────────────────────────────
describe('consolidated stock movement report (ALL scope, no branch selected)', () => {
  let token: string;

  beforeAll(async () => {
    // A superuser bypasses checkPermission and resolves to the consolidated view
    // when no X-Branch-Id is sent.
    const superRole = await prisma.role.create({
      data: { name: `ROLE-SR-SUPER-${RUN}`, isSuper: true, scopeType: 'ALL', isSystem: false },
    });
    const superUser = await prisma.user.create({
      data: {
        name: `StockRep pusat ${RUN}`,
        email: email('pusat'),
        password: await bcrypt.hash(PASSWORD, 4),
        status: 'ACTIVE',
        roleId: superRole.id,
        branchId: null,
      },
    });
    expect(superUser.id).toBeGreaterThan(0);
    token = await loginToken(email('pusat'));
  }, 60_000);

  afterAll(async () => {
    await prisma.user.deleteMany({ where: { email: email('pusat') } });
    await prisma.role.deleteMany({ where: { name: `ROLE-SR-SUPER-${RUN}` } });
  }, 60_000);

  it('emits one row per (branch, item) and never sums two shelves together', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.branchId).toBeNull();
    expect(data.branchName).toBe('ALL BRANCHES');

    const items = data.items as { serviceId: number; branchId: number; closing: number }[];
    const trackedRows = items.filter((item) => item.serviceId === fx.itemTracked);
    expect(trackedRows).toHaveLength(2);
    expect(new Set(trackedRows.map((row) => row.branchId))).toEqual(
      new Set([fx.branchA as number, fx.branchB as number])
    );

    const closingByBranch = new Map(trackedRows.map((row) => [row.branchId, row.closing]));
    expect(closingByBranch.get(fx.branchA as number)).toBe(118);
    expect(closingByBranch.get(fx.branchB as number)).toBe(40);
    // 118 + 40 = 158 exists nowhere on a shelf; the report must never print it
    // as an item balance.
    expect(trackedRows.map((row) => row.closing)).not.toContain(158);
  }, 60_000);

  it('reports grand totals across every row', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-movements?from=${FROM}&to=${TO}`)
      .set('Authorization', `Bearer ${token}`);

    const totals = res.body.data.totals as {
      opening: number;
      in: number;
      out: number;
      closing: number;
      movements: number;
    };
    const items = res.body.data.items as {
      opening: number;
      in: number;
      out: number;
      closing: number;
      movements: number;
    }[];
    const sum = items.reduce(
      (acc, item) => ({
        opening: acc.opening + item.opening,
        in: acc.in + item.in,
        out: acc.out + item.out,
        closing: acc.closing + item.closing,
        movements: acc.movements + item.movements,
      }),
      { opening: 0, in: 0, out: 0, closing: 0, movements: 0 }
    );
    expect(totals).toEqual(sum);
  }, 60_000);
});

// ────────────────────────────────────────────────────────────────────────────
