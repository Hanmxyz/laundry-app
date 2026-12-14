/**
 * Branch restock expenses — the RESTOCK half of /api/expenses.
 *
 * The assertions that matter:
 *
 *   * an OPERATIONAL expense is byte-for-byte what it was: no `expense_items`,
 *     no stock movement, `kind = OPERATIONAL`, `items = []`,
 *   * a RESTOCK expense derives `amount` from its lines and raises the shelf
 *     counter, one PURCHASE movement per line with the right before/after,
 *   * a client-supplied `amount`, an empty `items`, a duplicate service, a
 *     non-stock service and another branch's private service are all 400s,
 *   * voiding reverses the stock and refuses (409) once it has been sold,
 *   * re-activating puts the stock back,
 *   * a cashier (who holds `expenses canCreate` but NOT `branchExpenses`) can
 *     file an operational expense and cannot file a restock,
 *   * a branch-scoped owner cannot be redirected to another branch by a header.
 *
 * Fixtures are private roles/branches/services/users/tokens, removed in
 * `afterAll` children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { ValidationError } from '../config/errors';
import {
  assertNoDuplicateServices,
  computeLineSubtotal,
  computeRestockAmount,
} from '../domain/expenses/restock';
import { fromCents, toCents } from '../domain/shared/money';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'BranchExp!Passw0rd';

const email = (label: string) => `bx.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  kasirRole: number;
  ownerRole: number;
  kasirA: number;
  ownerA: number;
  kasirB: number;
  itemSoap: number;
  itemSoftener: number;
  itemNonStock: number;
  itemBranchB: number;
}

const fx: Partial<Fixtures> = {};

const state: { restockId?: number; operationalId?: number } = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

/**
 * Movements written for one expense, oldest first.
 *
 * The note is the only link the ledger has to the expense, and it is exact per
 * event (`Restock expense #12` / `Void restock expense #12` / `Re-activated
 * restock expense #12`) — a `contains: '#1'` filter would also catch #10..#19.
 */
async function movementsFor(expenseId: number) {
  return prisma.stockMovement.findMany({
    where: {
      note: {
        in: [
          `Restock expense #${expenseId}`,
          `Void restock expense #${expenseId}`,
          `Re-activated restock expense #${expenseId}`,
        ],
      },
    },
    orderBy: { id: 'asc' },
  });
}

async function shelfQuantity(branchId: number, serviceId: number): Promise<number> {
  const row = await prisma.branchStock.findUnique({
    where: { branchId_serviceId: { branchId, serviceId } },
  });
  return row?.quantity ?? 0;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // Cashier: `expenses canCreate` (operational money-out) and NO branchExpenses.
  const kasirRole = await prisma.role.create({
    data: { name: `ROLE-BX-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.kasirRole = kasirRole.id;
  for (const [menu, flags] of [
    ['expenses', { canRead: true, canCreate: true }],
    ['branchStock', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: kasirRole.id, menu, ...flags } });
  }

  // Branch owner: full control of expenses AND the restock grant.
  const ownerRole = await prisma.role.create({
    data: { name: `ROLE-BX-OWNER-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.ownerRole = ownerRole.id;
  for (const [menu, flags] of [
    ['expenses', { canRead: true, canCreate: true, canUpdate: true }],
    ['branchExpenses', { canRead: true, canCreate: true, canUpdate: true }],
    ['branchStock', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: ownerRole.id, menu, ...flags } });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-BX-A-${RUNU}`, name: `BranchExp Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-BX-B-${RUNU}`, name: `BranchExp Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number, roleId: number) =>
    prisma.user.create({
      data: {
        name: `BranchExp ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.kasirA = (await mkUser('kasira', branchA.id, kasirRole.id)).id;
  fx.ownerA = (await mkUser('ownera', branchA.id, ownerRole.id)).id;
  fx.kasirB = (await mkUser('kasirb', branchB.id, kasirRole.id)).id;

  const mkService = (label: string, overrides: Record<string, unknown> = {}) =>
    prisma.service.create({
      data: {
        code: `BX-${label}-${RUNU}`,
        name: `BranchExp ${label}`,
        category: 'ITEM',
        unitType: 'ITEM',
        price: '5000.00',
        isActive: true,
        tracksStock: true,
        minStock: 2,
        ...overrides,
      },
    });

  // Two GLOBAL stock-tracked items: the shared catalogue every branch may buy.
  fx.itemSoap = (await mkService('SOAP')).id;
  fx.itemSoftener = (await mkService('SOFTENER')).id;
  // A global service that is NOT stock-tracked: buying it makes no sense.
  fx.itemNonStock = (await mkService('NONSTOCK', { tracksStock: false })).id;
  // Branch B's own private ITEM: branch A must not be able to buy it.
  fx.itemBranchB = (await mkService('BPRIVATE', { branchId: branchB.id })).id;
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  // Children before parents: movements and counters hold RESTRICT FKs to
  // services; expense_items go with their expense (ON DELETE CASCADE).
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.expense.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.kasirRole, fx.ownerRole].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 0. Pure arithmetic (no database)
// ────────────────────────────────────────────────────────────────────────────
describe('restock amount builder', () => {
  it('sums quantity x unitCost in integer cents', () => {
    expect(
      computeRestockAmount([
        { quantity: 20, unitCost: '7500.00' },
        { quantity: 10, unitCost: '12000.00' },
      ])
    ).toBe('270000.00');
    // 3 x 0.10 must be 0.30, not 0.30000000000000004.
    expect(computeRestockAmount([{ quantity: 3, unitCost: '0.10' }])).toBe('0.30');
  });

  it('refuses a total of zero', () => {
    expect(() => computeRestockAmount([{ quantity: 5, unitCost: '0.00' }])).toThrow(ValidationError);
  });

  it('names the duplicate serviceId', () => {
    expect(() => assertNoDuplicateServices([{ serviceId: 7 }, { serviceId: 7 }])).toThrow(
      /duplicate serviceId 7/
    );
  });

  it('computes a totalCost line subtotal exactly, with no per-unit rounding', () => {
    // 15 pieces totalling 10000: the receipt money is the money — NOT
    // 15 x round(10000/15) = 10000.05, and not a float 9999.999999.
    expect(computeLineSubtotal({ quantity: 15, totalCost: '10000' })).toBe(toCents('10000'));
    expect(fromCents(computeLineSubtotal({ quantity: 15, totalCost: '10000' }))).toBe('10000.00');
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 1. Create
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/expenses', () => {
  it('records an operational expense with no items and no stock movement (regression)', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'LISTRIK', amount: '150000.50', note: 'Token PLN' });

    expect(res.status).toBe(201);
    expect(res.body.data.kind).toBe('OPERATIONAL');
    expect(res.body.data.items).toEqual([]);
    expect(res.body.data.branchId).toBe(fx.branchA);
    expect(Number(res.body.data.amount)).toBe(150000.5);

    state.operationalId = res.body.data.id as number;

    const lines = await prisma.expenseItem.count({ where: { expenseId: state.operationalId } });
    expect(lines).toBe(0);
    expect(await movementsFor(state.operationalId as number)).toHaveLength(0);
  }, 30_000);

  it('records a restock expense, derives the amount and raises the shelf', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        note: 'Belanja bulanan',
        items: [
          { serviceId: fx.itemSoap, quantity: 20, unitCost: '7500.00' },
          { serviceId: fx.itemSoftener, quantity: 10, unitCost: '12000.00' },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.kind).toBe('RESTOCK');
    expect(Number(res.body.data.amount)).toBe(270000);
    expect(res.body.data.branchId).toBe(fx.branchA);
    expect(res.body.data.recordedBy).toBe(fx.ownerA);

    const items = res.body.data.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({
      serviceId: fx.itemSoap,
      quantity: 20,
      unitCost: '7500.00',
      subtotal: '150000.00',
      code: `BX-SOAP-${RUNU}`,
    });
    expect(items[1]).toMatchObject({
      serviceId: fx.itemSoftener,
      quantity: 10,
      unitCost: '12000.00',
      subtotal: '120000.00',
    });

    state.restockId = res.body.data.id as number;

    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(20);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoftener as number)).toBe(10);

    const movements = await movementsFor(state.restockId as number);
    expect(movements).toHaveLength(2);
    expect(movements.every((row) => row.type === 'PURCHASE')).toBe(true);
    expect(movements[0]).toMatchObject({
      serviceId: fx.itemSoap,
      quantity: 20,
      quantityBefore: 0,
      quantityAfter: 20,
    });
    expect(movements[1]).toMatchObject({
      serviceId: fx.itemSoftener,
      quantity: 10,
      quantityBefore: 0,
      quantityAfter: 10,
    });
  }, 30_000);

  it('refuses an amount on a restock expense (400)', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        amount: '270000.00',
        items: [{ serviceId: fx.itemSoap, quantity: 1, unitCost: '7500.00' }],
      });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/amount is computed from the restock lines/);
  }, 30_000);

  it('refuses a restock expense with no items (400)', async () => {
    const token = await loginToken(email('ownera'));

    for (const items of [[], undefined]) {
      const res = await request(app)
        .post('/api/expenses')
        .set('Authorization', `Bearer ${token}`)
        .send({ kind: 'RESTOCK', category: 'SABUN', ...(items === undefined ? {} : { items }) });

      expect(res.status).toBe(400);
      expect(String(res.body.error.message)).toMatch(/needs at least one item/);
    }
  }, 30_000);

  it('refuses a duplicate serviceId (400)', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [
          { serviceId: fx.itemSoap, quantity: 1, unitCost: '7500.00' },
          { serviceId: fx.itemSoap, quantity: 2, unitCost: '7500.00' },
        ],
      });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(new RegExp(`duplicate serviceId ${fx.itemSoap}`));
  }, 30_000);

  it('refuses a service that does not track stock (400)', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [{ serviceId: fx.itemNonStock, quantity: 1, unitCost: '7500.00' }],
      });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/does not track stock/);
  }, 30_000);

  it("refuses another branch's private service (400)", async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [{ serviceId: fx.itemBranchB, quantity: 1, unitCost: '7500.00' }],
      });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/not available in this branch/);
  }, 30_000);

  it('refuses an operational expense that carries items (400)', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        category: 'SABUN',
        amount: '7500.00',
        items: [{ serviceId: fx.itemSoap, quantity: 1, unitCost: '7500.00' }],
      });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/items are only allowed when kind is RESTOCK/);
  }, 30_000);

  it('accepts a totalCost line: amount is the receipt total exactly and the stored unit cost is the rounded estimate', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        note: 'Supplier receipt total',
        items: [{ serviceId: fx.itemSoap, quantity: 15, totalCost: '10000' }],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.amount).toBe('10000.00');

    const items = res.body.data.items as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    // The money is the line total EXACTLY — not 15 x round(10000/15) = 10000.05.
    expect(items[0].subtotal).toBe('10000.00');
    // The response exposes the STORED estimate: 10000 / 15 = 666.666... -> 666.67.
    expect(items[0].unitCost).toBe('666.67');

    const stored = await prisma.expenseItem.findFirst({
      where: { expenseId: res.body.data.id as number, serviceId: fx.itemSoap as number },
    });
    expect(String(stored?.unitCost)).toBe('666.67');

    // The shelf still rises by the full quantity.
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(20 + 15);

    // Restore the shelf: the later void/re-activate tests assert exact counters
    // (20/10) that this test has no business changing.
    await prisma.branchStock.update({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.itemSoap as number } },
      data: { quantity: 20 },
    });
  }, 30_000);

  it('accepts mixed modes in one request: amount is the exact sum of the line subtotals', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [
          { serviceId: fx.itemSoap, quantity: 3, unitCost: '7500.00' },
          { serviceId: fx.itemSoftener, quantity: 7, totalCost: '5000' },
        ],
      });

    expect(res.status).toBe(201);
    // unitCost line: 3 x 7500 = 22500; totalCost line: 5000 exactly. Sum 27500.
    expect(res.body.data.amount).toBe('27500.00');

    const items = res.body.data.items as Array<Record<string, unknown>>;
    expect(items[0]).toMatchObject({ unitCost: '7500.00', subtotal: '22500.00' });
    expect(items[1]).toMatchObject({ unitCost: '714.29', subtotal: '5000.00' });

    // INVARIANT: amount === sum(items[].subtotal) in integer cents.
    const subtotalCents = items.reduce((sum, item) => sum + toCents(item.subtotal as string), 0);
    expect(toCents(res.body.data.amount as string)).toBe(subtotalCents);

    // Restore the shelf: this test added 3 + 7 units; the later void/re-activate
    // tests assert exact counters (20/10) that must survive it.
    await prisma.branchStock.update({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.itemSoap as number } },
      data: { quantity: 20 },
    });
    await prisma.branchStock.update({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.itemSoftener as number } },
      data: { quantity: 10 },
    });
  }, 30_000);

  it('refuses a line that sends both unitCost and totalCost (400)', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [{ serviceId: fx.itemSoap, quantity: 1, unitCost: '7500.00', totalCost: '10000' }],
      });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(
      new RegExp(`send either unitCost or totalCost for serviceId ${fx.itemSoap}, not both`)
    );
  }, 30_000);

  it('refuses a line that sends neither unitCost nor totalCost (400)', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [{ serviceId: fx.itemSoap, quantity: 1 }],
      });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(
      new RegExp(`send either unitCost or totalCost for serviceId ${fx.itemSoap}`)
    );
  }, 30_000);

  it('refuses a totalCost of zero or an invalid decimal format (400)', async () => {
    const token = await loginToken(email('ownera'));

    for (const totalCost of ['0', '0.00', '-5000', '10000.999', 'abc']) {
      const res = await request(app)
        .post('/api/expenses')
        .set('Authorization', `Bearer ${token}`)
        .send({
          kind: 'RESTOCK',
          category: 'SABUN',
          items: [{ serviceId: fx.itemSoap, quantity: 1, totalCost }],
        });

      expect(res.status).toBe(400);
      expect(String(res.body.error.message)).toMatch(/totalCost/);
    }
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Read
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/expenses', () => {
  it('filters on ?kind=RESTOCK and returns the lines with each row', async () => {
    const token = await loginToken(email('ownera'));

    const restock = await request(app)
      .get('/api/expenses?kind=RESTOCK&limit=100')
      .set('Authorization', `Bearer ${token}`);
    expect(restock.status).toBe(200);

    const restockRows = restock.body.data as Array<{ id: number; kind: string; items: unknown[] }>;
    expect(restockRows.every((row) => row.kind === 'RESTOCK')).toBe(true);
    expect(restockRows.map((row) => row.id)).toContain(state.restockId);

    const detail = restockRows.find((row) => row.id === state.restockId);
    expect(detail?.items).toHaveLength(2);

    const operational = await request(app)
      .get('/api/expenses?kind=OPERATIONAL&limit=100')
      .set('Authorization', `Bearer ${token}`);
    expect(operational.status).toBe(200);

    const operationalRows = operational.body.data as Array<{ id: number; kind: string; items: unknown[] }>;
    expect(operationalRows.every((row) => row.kind === 'OPERATIONAL')).toBe(true);
    expect(operationalRows.map((row) => row.id)).toContain(state.operationalId);
    expect(operationalRows.map((row) => row.id)).not.toContain(state.restockId);
    expect(operationalRows.find((row) => row.id === state.operationalId)?.items).toEqual([]);

    // An unknown ?kind= is ignored rather than a 400: a stale bookmark still works.
    const unknown = await request(app)
      .get('/api/expenses?kind=WHATEVER&limit=100')
      .set('Authorization', `Bearer ${token}`);
    expect(unknown.status).toBe(200);
  }, 30_000);

  it('serves the detail with kind and items', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .get(`/api/expenses/${state.restockId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.kind).toBe('RESTOCK');
    expect(res.body.data.items).toHaveLength(2);
    expect(res.body.data.items[0].subtotal).toBe('150000.00');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Void and re-activate
// ────────────────────────────────────────────────────────────────────────────
describe('PATCH /api/expenses/:id/status', () => {
  it('voiding a restock drops the shelf counter and writes PURCHASE_VOID', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .patch(`/api/expenses/${state.restockId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'INACTIVE' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('INACTIVE');

    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(0);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoftener as number)).toBe(0);

    const movements = await movementsFor(state.restockId as number);
    const voids = movements.filter((row) => row.type === 'PURCHASE_VOID');
    expect(voids).toHaveLength(2);
    expect(voids[0]).toMatchObject({
      serviceId: fx.itemSoap,
      quantity: -20,
      quantityBefore: 20,
      quantityAfter: 0,
    });
  }, 30_000);

  it('re-activating puts the stock back with a second PURCHASE row', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .patch(`/api/expenses/${state.restockId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'ACTIVE' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('ACTIVE');

    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(20);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoftener as number)).toBe(10);

    // Re-activation appends a NEW PURCHASE per line — the original create rows
    // stay untouched, so the ledger reads: bought, voided, bought again.
    const reactivated = (await movementsFor(state.restockId as number)).filter(
      (row) => row.note === `Re-activated restock expense #${state.restockId}`
    );
    expect(reactivated).toHaveLength(2);
    expect(reactivated[0]).toMatchObject({
      type: 'PURCHASE',
      serviceId: fx.itemSoap,
      quantity: 20,
      quantityBefore: 0,
      quantityAfter: 20,
    });
  }, 30_000);

  it('re-sending the same status writes no movement rows (idempotent)', async () => {
    const token = await loginToken(email('ownera'));

    const before = await movementsFor(state.restockId as number);

    const res = await request(app)
      .patch(`/api/expenses/${state.restockId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'ACTIVE' });

    expect(res.status).toBe(200);
    expect(await movementsFor(state.restockId as number)).toHaveLength(before.length);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(20);
  }, 30_000);

  it('refuses to void a restock whose stock was already sold (409)', async () => {
    const token = await loginToken(email('ownera'));

    const created = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [{ serviceId: fx.itemSoap, quantity: 5, unitCost: '7500.00' }],
      });
    expect(created.status).toBe(201);
    const expenseId = created.body.data.id as number;

    // Simulate the shelf having been sold down to 1: 5 were bought, 4 are gone.
    await prisma.branchStock.update({
      where: {
        branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.itemSoap as number },
      },
      data: { quantity: 1 },
    });

    const res = await request(app)
      .patch(`/api/expenses/${expenseId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'INACTIVE' });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/manual shelf count/);

    // Nothing was written: the counter is untouched and the expense is still ACTIVE.
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(1);
    const stored = await prisma.expense.findUnique({ where: { id: expenseId } });
    expect(stored?.status).toBe('ACTIVE');
    expect((await movementsFor(expenseId)).filter((row) => row.type === 'PURCHASE_VOID')).toHaveLength(0);
  }, 30_000);

  it('leaves an operational expense voidable without the restock grant', async () => {
    // The owner holds both grants; what matters here is that the restock guard
    // does not fire for an OPERATIONAL row, so the pre-existing path is intact.
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .patch(`/api/expenses/${state.operationalId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'INACTIVE' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('INACTIVE');
    expect(await movementsFor(state.operationalId as number)).toHaveLength(0);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Permissions and tenancy
// ────────────────────────────────────────────────────────────────────────────
describe('restock permissions', () => {
  it('refuses a cashier a restock expense (403) but allows an operational one (201)', async () => {
    const token = await loginToken(email('kasira'));

    const restock = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [{ serviceId: fx.itemSoap, quantity: 1, unitCost: '7500.00' }],
      });
    expect(restock.status).toBe(403);
    expect(String(restock.body.error.message)).toMatch(/branchExpenses/);

    const operational = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'AIR', amount: '25000.00' });
    expect(operational.status).toBe(201);
    expect(operational.body.data.kind).toBe('OPERATIONAL');
  }, 30_000);

  it('ignores an X-Branch-Id that points at another branch (session wins)', async () => {
    const token = await loginToken(email('ownera'));

    // The header is ignored for a BRANCH-scoped caller: the write still lands in
    // branch A, and branch B's private item is still invisible.
    const operational = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchB))
      .send({ category: 'GAS', amount: '90000.00' });
    expect(operational.status).toBe(201);
    expect(operational.body.data.branchId).toBe(fx.branchA);

    const restock = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchB))
      .send({
        kind: 'RESTOCK',
        category: 'SABUN',
        items: [{ serviceId: fx.itemBranchB, quantity: 1, unitCost: '7500.00' }],
      });
    expect(restock.status).toBe(400);
    expect(String(restock.body.error.message)).toMatch(/not available in this branch/);
  }, 30_000);

  it("keeps branch A's restock rows invisible to branch B", async () => {
    const token = await loginToken(email('kasirb'));

    const list = await request(app)
      .get('/api/expenses?kind=RESTOCK&limit=100')
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect((list.body.data as Array<{ id: number }>).map((row) => row.id)).not.toContain(
      state.restockId
    );

    const detail = await request(app)
      .get(`/api/expenses/${state.restockId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(detail.status).toBe(404);
  }, 30_000);
});
