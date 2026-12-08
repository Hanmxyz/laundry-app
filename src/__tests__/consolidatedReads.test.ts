/**
 * Consolidated-reads acceptance gate (central-office "Pusat" profile).
 *
 * An ALL-scoped user that selects NO branch (no X-Branch-Id) gets the
 * CONSOLIDATED view: lists and reports across every branch, each row tagged
 * with its own branchId. A BRANCH-scoped user on the same endpoints is pinned
 * to its own branch and must never see another branch's rows. WRITES without
 * a selected branch stay a 400 — a record is never written without a branch.
 *
 * Endpoints covered:
 *   * GET /api/reports/shift-recap        — consolidated summary (branchId null)
 *   * GET /api/reports/stock-items        — rows span branches, each tagged
 *   * GET /api/branch-stocks              — matrix rows across branches
 *   * GET /api/coin-movements (+ /balance)— no branch filter, balance summed
 *   * POST /api/shift-closures            — still 400 without a branch
 *   * PUT  /api/branch-stocks/:serviceId  — still 400 without a branch
 *
 * Fixtures follow the wave test discipline: per-run token suffixes, removed
 * in `afterAll` children before parents (FKs are ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { jakartaBusinessDate } from '../domain/shared/jakarta';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'ConsRead!Passw0rd';
const TODAY = jakartaBusinessDate();

const email = (label: string) => `cr.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleSuper: number;
  roleAdmin: number;
  superUser: number;
  adminA: number;
  templateA: number;
  templateB: number;
  itemSvc: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // Central-office superuser (isSuper bypasses checkPermission) and a
  // BRANCH-scoped admin with read grants on every endpoint under test.
  const roleSuper = await prisma.role.create({
    data: { name: `ROLE-CR-SUPER-${RUN}`, isSuper: true, scopeType: 'ALL', isSystem: false },
  });
  const roleAdmin = await prisma.role.create({
    data: { name: `ROLE-CR-ADMIN-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleSuper = roleSuper.id;
  fx.roleAdmin = roleAdmin.id;
  for (const [menu, flags] of [
    ['reports', { canRead: true }],
    ['branchStock', { canRead: true, canUpdate: true }],
    ['coinMovements', { canRead: true, canCreate: true }],
    ['shiftClosures', { canRead: true, canCreate: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: roleAdmin.id, menu, ...flags } });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-CR-A-${RUNU}`, name: `ConsRead Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-CR-B-${RUNU}`, name: `ConsRead Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `ConsRead ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.superUser = (await mkUser('pusat', roleSuper.id, null)).id;
  fx.adminA = (await mkUser('adena', roleAdmin.id, branchA.id)).id;

  // All-day windows so the fixtures land inside them regardless of the clock.
  const allDay = { startTime: new Date('1970-01-01T00:00:00.000Z'), endTime: new Date('1970-01-01T23:59:00.000Z') };
  fx.templateA = (
    await prisma.shiftTemplate.create({ data: { branchId: branchA.id, name: `Shift CR A ${RUN}`, ...allDay, isActive: true } })
  ).id;
  fx.templateB = (
    await prisma.shiftTemplate.create({ data: { branchId: branchB.id, name: `Shift CR B ${RUN}`, ...allDay, isActive: true } })
  ).id;

  // One stock-tracked ITEM service, counted in BOTH branches — the matrix
  // must then carry two rows for it, one per branch.
  const itemSvc = await prisma.service.create({
    data: {
      code: `CR-ITEM-${RUNU}`,
      name: `ConsRead Sabun ${RUN}`,
      category: 'ITEM',
      unitType: 'ITEM',
      price: '5000.00',
      isActive: true,
      tracksStock: true,
      minStock: 2,
    },
  });
  fx.itemSvc = itemSvc.id;
  await prisma.branchStock.create({ data: { branchId: branchA.id, serviceId: itemSvc.id, quantity: 20 } });
  await prisma.branchStock.create({ data: { branchId: branchB.id, serviceId: itemSvc.id, quantity: 10 } });

  // Orders in both branches so the stock-item report has rows per branch.
  const businessDate = new Date(`${TODAY}T00:00:00.000Z`);
  const mkOrder = async (branchId: number, templateId: number, dailySeq: number, qty: number) => {
    const order = await prisma.order.create({
      data: {
        branchId,
        code: `IST-${TODAY.replaceAll('-', '')}-${String(dailySeq).padStart(3, '0')}-${RUNU.slice(-3)}`,
        dailySeq,
        businessDate,
        shiftId: templateId,
        customerName: `ConsRead Cust ${branchId}`,
        status: 'RECEIVED',
        subtotal: `${qty * 5000}.00`,
        total: `${qty * 5000}.00`,
        paidAmount: `${qty * 5000}.00`,
        bbAmount: '0.00',
        createdById: fx.adminA,
      },
    });
    await prisma.orderItem.create({
      data: {
        branchId,
        orderId: order.id,
        serviceId: itemSvc.id,
        name: `ConsRead Sabun ${RUN}`,
        qty,
        unitPrice: '5000.00',
        subtotal: `${qty * 5000}.00`,
      },
    });
    await prisma.payment.create({
      data: {
        branchId,
        orderId: order.id,
        shiftId: templateId,
        method: 'CASH',
        amount: `${qty * 5000}.00`,
        tenderedAmount: `${qty * 5000}.00`,
        changeAmount: '0.00',
        receivedById: fx.adminA,
      },
    });
  };
  await mkOrder(branchA.id, fx.templateA as number, 1, 3);
  await mkOrder(branchB.id, fx.templateB as number, 2, 1);

  // Coin movements in both branches so the consolidated ledger + balance
  // cross branches.
  await prisma.coinMovement.create({ data: { branchId: branchA.id, type: 'BELI_SUPPLIER', quantity: 100, actorId: fx.adminA } });
  await prisma.coinMovement.create({ data: { branchId: branchB.id, type: 'BELI_SUPPLIER', quantity: 40, actorId: fx.adminA } });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.coinMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleSuper, fx.roleAdmin].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// Superadmin WITHOUT X-Branch-Id — the consolidated view
// ────────────────────────────────────────────────────────────────────────────
describe('consolidated reads (ALL scope, no branch selected)', () => {
  let token: string;

  beforeAll(async () => {
    token = await loginToken(email('pusat'));
  });

  it('shift-recap: 200 with a consolidated summary (branchId null)', async () => {
    const res = await request(app)
      .get(`/api/reports/shift-recap?date=${TODAY}&shiftTemplateId=${fx.templateA}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    // Consolidated summary: the branch tag is null, not a number.
    expect(res.body.data.branchId).toBeNull();
  }, 30_000);

  it('stock-items: 200, rows carry branchId and can span branches', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-items?from=${TODAY}&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);

    const data = res.body.data;
    expect(data.branchId).toBeNull();
    expect(data.branchName).toBe('ALL BRANCHES');

    const rows = data.rows as { branchId: number; branchName: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => typeof r.branchId === 'number')).toBe(true);
    const branchIds = new Set(rows.map((r) => r.branchId));
    // Both fixture branches have an order today — consolidated rows span them.
    expect(branchIds.has(fx.branchA as number)).toBe(true);
    expect(branchIds.has(fx.branchB as number)).toBe(true);
  }, 30_000);

  it('branch-stocks: 200, matrix rows span branches, quantities never summed', async () => {
    const res = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);

    const rows = res.body.data as { serviceId: number; branchId: number; quantity: number; branchName: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => typeof r.branchId === 'number')).toBe(true);

    // The fixture service is counted 20 (A) and 10 (B) — the matrix must
    // carry one row PER ACTIVE BRANCH (the seeded shop branches too), each
    // tagged with its own branchId. Quantities are never summed: no row is 30.
    const svcRows = rows.filter((r) => r.serviceId === fx.itemSvc);
    expect(svcRows.length).toBeGreaterThanOrEqual(2);
    expect(new Set(svcRows.map((r) => r.branchId)).size).toBe(svcRows.length);
    const qtyByBranch = new Map(svcRows.map((r) => [r.branchId, r.quantity]));
    expect(qtyByBranch.get(fx.branchA as number)).toBe(20);
    expect(qtyByBranch.get(fx.branchB as number)).toBe(10);
    expect([...qtyByBranch.values()]).not.toContain(30);
    expect(new Set(rows.map((r) => r.branchId)).size).toBeGreaterThanOrEqual(2);
  }, 30_000);

  it('coin-movements + balance: 200, ledger rows span branches and the balance is the global signed sum', async () => {
    const list = await request(app)
      .get('/api/coin-movements?limit=100')
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect(list.body.success).toBe(true);

    const items = list.body.data as { id: number; branchId: number }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((r) => typeof r.branchId === 'number')).toBe(true);

    const balance = await request(app)
      .get('/api/coin-movements/balance')
      .set('Authorization', `Bearer ${token}`);
    expect(balance.status).toBe(200);
    expect(balance.body.data.branchId).toBeNull();
    // The endpoint is a signed SUM over the whole ledger, so the assertion is
    // taken from the ledger itself rather than from a hard-coded 140: sibling
    // suites write coin movements (e.g. the -1 JUAL in transactionReport) and
    // `npm test` runs files in parallel, so an absolute number races.
    const ledger = await prisma.coinMovement.aggregate({ _sum: { quantity: true } });
    expect(balance.body.data.balance).toBe(ledger._sum.quantity ?? 0);
    // The fixtures still have to be in there: +100 (A) + 40 (B).
    expect(ledger._sum.quantity ?? 0).toBeGreaterThanOrEqual(140);
  }, 30_000);

  it('POST /api/shift-closures without a branch still 400s', async () => {
    const res = await request(app)
      .post('/api/shift-closures')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessDate: TODAY, shiftTemplateId: fx.templateA, physicalCash: '0.00' });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Select a branch/i);
  }, 30_000);

  it('PUT /api/branch-stocks/:serviceId without a branch still 400s', async () => {
    const res = await request(app)
      .put(`/api/branch-stocks/${fx.itemSvc}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 25 });
    expect(res.status).toBe(400);
    expect(res.body.error.message).toMatch(/Select a branch/i);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// Branch admin on the SAME endpoints — pinned, no leak
// ────────────────────────────────────────────────────────────────────────────
describe('branch-scoped reads stay pinned (no consolidated leak)', () => {
  let token: string;

  beforeAll(async () => {
    token = await loginToken(email('adena'));
  });

  it('shift-recap: pinned to its own branch', async () => {
    const res = await request(app)
      .get(`/api/reports/shift-recap?date=${TODAY}&shiftTemplateId=${fx.templateA}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.branchId).toBe(fx.branchA);
  }, 30_000);

  it('stock-items: only its own branch rows', async () => {
    const res = await request(app)
      .get(`/api/reports/stock-items?from=${TODAY}&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.branchId).toBe(fx.branchA);
    const rows = res.body.data.rows as { branchId: number }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.branchId === fx.branchA)).toBe(true);
  }, 30_000);

  it('branch-stocks: only its own branch rows', async () => {
    const res = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    const rows = res.body.data as { branchId?: number; serviceId: number; quantity: number }[];
    // Single-branch mode returns the classic matrix (no branch tags needed).
    const svcRows = rows.filter((r) => r.serviceId === fx.itemSvc);
    expect(svcRows.length).toBe(1);
    expect(svcRows[0].quantity).toBe(20);
  }, 30_000);

  it('coin-movements + balance: only its own branch ledger', async () => {
    const list = await request(app)
      .get('/api/coin-movements?limit=100')
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    const items = list.body.data as { branchId: number }[];
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((r) => r.branchId === fx.branchA)).toBe(true);

    const balance = await request(app)
      .get('/api/coin-movements/balance')
      .set('Authorization', `Bearer ${token}`);
    expect(balance.status).toBe(200);
    expect(balance.body.data.branchId).toBe(fx.branchA);
    expect(balance.body.data.balance).toBe(100);
  }, 30_000);
});
