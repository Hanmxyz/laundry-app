/**
 * Wave 5 acceptance gate — service-based stock (products retired) and the coin
 * ledger (Android: MutasiKoin).
 *
 * The assertions that matter:
 *
 *   * selling a tracksStock service deducts `branch_stocks` and files a SALE
 *     movement with correct before/after counters, in the same transaction,
 *   * an APPROVED void request puts the sold items back with a RESTORE movement,
 *   * the shelf status derives from quantity vs the service's `minStock`:
 *     HABIS (0) / MENIPIS (<= minStock) / AMAN,
 *   * `tracksStock: true` on a non-ITEM service is refused at the boundary (400),
 *   * an order selling coin-dispensing services appends ONE auto-JUAL coin
 *     movement equal to SUM(coin_out × qty), linked to the order,
 *   * POST /api/coin-movements refuses a manual JUAL (400) — JUAL is
 *     system-only,
 *   * GET /api/coin-movements/balance is the signed SUM over the branch ledger,
 *   * tenant isolation: branch B sees neither branch A's stock rows nor its
 *     coin movements.
 *
 * Fixtures are private roles/branches/services/users, removed in `afterAll`
 * children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Wave5!Passw0rd';

const email = (label: string) => `w5.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  cashierRole: number;
  ownerRole: number;
  cashierA: number;
  ownerA: number;
  cashierB: number;
  templateA: number;
  templateB: number;
  /** tracksStock ITEM service (soap) with a shelf count in branch A. */
  itemSoap: number;
  /** tracksStock ITEM service never counted anywhere (status derivation). */
  itemEmpty: number;
  /** COIN service dispensing 1 coin per sale. */
  coinSvc: number;
  /** Plain KG service — no stock, no coins. */
  kgSvc: number;
}

const fx: Partial<Fixtures> = {};
const state: { orderStock?: number; orderCoin?: number } = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

async function createOrder(token: string, body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const cashierRole = await prisma.role.create({
    data: { name: `ROLE-W5-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.cashierRole = cashierRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['branchStock', { canRead: true }],
    ['coinMovements', { canRead: true, canCreate: true }],
    ['voidRequests', { canRead: true, canCreate: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: cashierRole.id, menu, ...flags } });
  }

  const ownerRole = await prisma.role.create({
    data: { name: `ROLE-W5-OWNER-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.ownerRole = ownerRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['branchStock', { canRead: true, canUpdate: true }],
    ['stockMovements', { canRead: true, canCreate: true }],
    ['coinMovements', { canRead: true, canCreate: true }],
    ['voidRequests', { canRead: true, canCreate: true, canUpdate: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: ownerRole.id, menu, ...flags } });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-W5-A-${RUNU}`, name: `Wave5 Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-W5-B-${RUNU}`, name: `Wave5 Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number, roleId: number) =>
    prisma.user.create({
      data: {
        name: `Wave5 ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.cashierA = (await mkUser('kasira', branchA.id, cashierRole.id)).id;
  fx.ownerA = (await mkUser('ownera', branchA.id, ownerRole.id)).id;
  fx.cashierB = (await mkUser('kasirb', branchB.id, cashierRole.id)).id;

  const allDay = {
    startTime: new Date('1970-01-01T00:00:00.000Z'),
    endTime: new Date('1970-01-01T23:59:00.000Z'),
  };
  fx.templateA = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchA.id, name: `W5 Shift A ${RUN}`, ...allDay, isActive: true },
    })
  ).id;
  fx.templateB = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchB.id, name: `W5 Shift B ${RUN}`, ...allDay, isActive: true },
    })
  ).id;

  const soap = await prisma.service.create({
    data: {
      code: `W5-SOAP-${RUNU}`,
      name: `Wave5 Sabun ${RUN}`,
      unitType: 'SASET',
      category: 'ITEM',
      price: '1000.00',
      tracksStock: true,
      minStock: 5,
      isActive: true,
    },
  });
  fx.itemSoap = soap.id;

  const empty = await prisma.service.create({
    data: {
      code: `W5-EMPTY-${RUNU}`,
      name: `Wave5 Sapu ${RUN}`,
      unitType: 'SASET',
      category: 'ITEM',
      price: '3000.00',
      tracksStock: true,
      minStock: 5,
      isActive: true,
    },
  });
  fx.itemEmpty = empty.id;

  const coin = await prisma.service.create({
    data: {
      code: `W5-COIN-${RUNU}`,
      name: `Wave5 Koin ${RUN}`,
      unitType: 'COIN',
      category: 'SELF_SERVICE',
      price: '5000.00',
      coinOut: 1,
      isActive: true,
    },
  });
  fx.coinSvc = coin.id;

  const kg = await prisma.service.create({
    data: {
      code: `W5-KG-${RUNU}`,
      name: `Wave5 Cuci ${RUN}`,
      unitType: 'KG',
      // FULL_SERVICE: the void/RESTORE case below needs a nota born
      // RECEIVED (SELF_SERVICE-only notas are instant-DONE, Wave 12).
      category: 'FULL_SERVICE',
      price: '7000.00',
      isActive: true,
    },
  });
  fx.kgSvc = kg.id;

  // Branch A holds 20 soap; branch B holds none of anything.
  await prisma.branchStock.create({
    data: { branchId: branchA.id, serviceId: soap.id, quantity: 20 },
  });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.order.updateMany({ where: { branchId: { in: branchIds } }, data: { voidRequestId: null } });
  await prisma.voidRequest.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.coinMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.cashierRole, fx.ownerRole].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Selling a tracksStock service moves the shelf
// ────────────────────────────────────────────────────────────────────────────
describe('tracksStock sale decrement', () => {
  it('deducts branch_stocks and files a SALE movement with correct before/after', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createOrder(token, {
      customerName: 'Bu Sabun',
      // A line of shop work (FULL_SERVICE) keeps the nota in the RECEIVED
      // chain so the void-request test below can act on it — an
      // ITEM-only nota is instant-DONE (Wave 12) and un-voidable.
      items: [
        { serviceId: fx.itemSoap, qty: '3' },
        { serviceId: fx.kgSvc, qty: '1' },
      ],
    });
    expect(res.status).toBe(201);
    state.orderStock = res.body.data.id as number;

    const stock = await prisma.branchStock.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.itemSoap as number } },
    });
    expect(stock?.quantity).toBe(17);

    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, serviceId: fx.itemSoap, type: 'SALE' },
      orderBy: { id: 'desc' },
    });
    expect(movement?.quantity).toBe(-3);
    expect(movement?.quantityBefore).toBe(20);
    expect(movement?.quantityAfter).toBe(17);
  }, 30_000);

  it('an APPROVED void request restores the shelf with a RESTORE movement', async () => {
    const cashier = await loginToken(email('kasira'));
    const owner = await loginToken(email('ownera'));

    const filed = await request(app)
      .post(`/api/orders/${state.orderStock}/void-requests`)
      .set('Authorization', `Bearer ${cashier}`)
      .send({ reason: 'Salah input sabun' });
    expect(filed.status).toBe(201);

    const decided = await request(app)
      .post(`/api/void-requests/${filed.body.data.id}/decide`)
      .set('Authorization', `Bearer ${owner}`)
      .send({ decision: 'APPROVED' });
    expect(decided.status).toBe(200);

    const stock = await prisma.branchStock.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.itemSoap as number } },
    });
    expect(stock?.quantity).toBe(20);

    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, serviceId: fx.itemSoap, type: 'RESTORE' },
      orderBy: { id: 'desc' },
    });
    expect(movement?.quantity).toBe(3);
    expect(movement?.quantityBefore).toBe(17);
    expect(movement?.quantityAfter).toBe(20);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Stock status derivation
// ────────────────────────────────────────────────────────────────────────────
describe('stock status derivation', () => {
  it('derives HABIS / MENIPIS / AMAN from quantity vs minStock', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);

    const rows = res.body.data as {
      serviceId: number;
      quantity: number;
      minStock: number;
      status: string;
    }[];

    // 20 on the shelf, minStock 5 -> AMAN.
    const soap = rows.find((r) => r.serviceId === fx.itemSoap);
    expect(soap?.status).toBe('AMAN');

    // Never counted -> quantity 0 -> HABIS.
    const empty = rows.find((r) => r.serviceId === fx.itemEmpty);
    expect(empty?.status).toBe('HABIS');

    // Drive soap down to its threshold (5) -> MENIPIS.
    const owner = await loginToken(email('ownera'));
    const set = await request(app)
      .put(`/api/branch-stocks/${fx.itemSoap}`)
      .set('Authorization', `Bearer ${owner}`)
      .send({ quantity: 5, note: 'MENIPIS probe' });
    expect(set.status).toBe(200);
    expect(set.body.data.stock.status).toBe('MENIPIS');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. tracksStock is DERIVED from category (one source of truth)
// ────────────────────────────────────────────────────────────────────────────
describe('tracksStock boundary', () => {
  it('refuses tracksStock=true on a non-ITEM service with 400', async () => {
    const superAdmin = process.env.SEED_SUPERADMIN_EMAIL;
    const password = process.env.SEED_SUPERADMIN_PASSWORD;
    expect(superAdmin, 'SEED_SUPERADMIN_EMAIL must be set for this suite').toBeTruthy();
    expect(password, 'SEED_SUPERADMIN_PASSWORD must be set for this suite').toBeTruthy();

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: superAdmin, password });
    expect(login.status).toBe(200);

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${login.body.data.token}`)
      .send({
        code: `W5-BAD-${RUNU}`,
        name: `Wave5 Bad ${RUN}`,
        unitType: 'KG',
        category: 'SELF_SERVICE',
        price: 7000,
        tracksStock: true,
      });

    // 400 either way: the key itself is forbidden (the flag is derived from
    // the category), and a non-ITEM service could never be tracked regardless.
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(await prisma.service.count({ where: { code: `W5-BAD-${RUNU}` } })).toBe(0);
  }, 30_000);

  it('creates an ITEM service as tracked WITHOUT any tracksStock key (derived)', async () => {
    const superAdmin = process.env.SEED_SUPERADMIN_EMAIL;
    const password = process.env.SEED_SUPERADMIN_PASSWORD;

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: superAdmin, password });
    expect(login.status).toBe(200);

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${login.body.data.token}`)
      .send({
        code: `W5-DER-${RUNU}`,
        name: `Wave5 Derived ${RUN}`,
        unitType: 'SASET',
        category: 'ITEM',
        price: 2000,
        minStock: 3,
        // no initialStock: a bare tracked ITEM must still be creatable
      });

    expect(res.status).toBe(201);
    // The row is BORN tracked — the silent-default bug this wave fixed.
    expect(res.body.data.service.tracksStock).toBe(true);
    expect(res.body.data.service.minStock).toBe(3);
    // The create result reports the (empty) opening seed for verification.
    expect(res.body.data.initialStock).toEqual([]);

    // And the derived row immediately appears in a branch stock matrix.
    const kasir = await loginToken(email('kasira'));
    const matrix = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${kasir}`);
    expect(matrix.status).toBe(200);
    const seeded = (matrix.body.data as { serviceId: number }[]).find(
      (r) => r.serviceId === res.body.data.service.id
    );
    expect(seeded).toBeDefined();

    await prisma.service.delete({ where: { id: res.body.data.service.id as number } });
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. The coin ledger
// ────────────────────────────────────────────────────────────────────────────
describe('coin movements', () => {
  it('an order selling coin services appends ONE auto-JUAL equal to SUM(coin_out x qty)', async () => {
    const token = await loginToken(email('kasira'));

    const res = await createOrder(token, {
      customerName: 'Pak Koin',
      items: [
        { serviceId: fx.coinSvc, qty: '2' },
        { serviceId: fx.kgSvc, qty: '1' },
      ],
    });
    expect(res.status).toBe(201);
    state.orderCoin = res.body.data.id as number;

    const movement = await prisma.coinMovement.findFirst({
      where: { branchId: fx.branchA, orderId: state.orderCoin, type: 'JUAL' },
    });
    // 2 coins sold (1 coin_out x qty 2); the KG line contributes nothing.
    expect(movement?.quantity).toBe(-2);

    // Exactly ONE JUAL row per order.
    const count = await prisma.coinMovement.count({
      where: { branchId: fx.branchA, orderId: state.orderCoin, type: 'JUAL' },
    });
    expect(count).toBe(1);
  }, 30_000);

  it('refuses a manual JUAL through POST /api/coin-movements (400)', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/coin-movements')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'JUAL', quantity: 5, note: 'hand-written sale' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  }, 30_000);

  it('the balance endpoint is the signed SUM over the branch ledger', async () => {
    const token = await loginToken(email('kasira'));

    // Manual movements: +10 BELI_SUPPLIER, -4 PANEN_COIN_BOX. Plus the -2 JUAL
    // above, so the expected balance is 10 - 4 - 2 = 4.
    await request(app)
      .post('/api/coin-movements')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'BELI_SUPPLIER', quantity: 10, note: 'restock' });
    await request(app)
      .post('/api/coin-movements')
      .set('Authorization', `Bearer ${token}`)
      .send({ type: 'PANEN_COIN_BOX', quantity: 4, note: 'morning harvest' });

    const res = await request(app)
      .get('/api/coin-movements/balance')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.branchId).toBe(fx.branchA);
    // +10 (beli) - 4 (panen) - 2 (jual) = 4.
    expect(res.body.data.balance).toBe(4);
  }, 30_000);

  it('keeps branch B coin ledger and stock rows invisible to branch A', async () => {
    const tokenA = await loginToken(email('kasira'));
    const tokenB = await loginToken(email('kasirb'));

    // Branch B records its own movement so an empty list cannot pass by luck.
    const own = await request(app)
      .post('/api/coin-movements')
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ type: 'BELI_SUPPLIER', quantity: 7, note: 'branch B restock' });
    expect(own.status).toBe(201);

    const resB = await request(app)
      .get('/api/coin-movements?limit=100')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(resB.status).toBe(200);
    const branchIdsB = new Set((resB.body.data as { branchId: number }[]).map((r) => r.branchId));
    expect(branchIdsB.size).toBeGreaterThan(0);
    for (const id of branchIdsB) expect(id).toBe(fx.branchB);

    const balanceB = await request(app)
      .get('/api/coin-movements/balance')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(balanceB.status).toBe(200);
    expect(balanceB.body.data.balance).toBe(7);

    // Branch A's stock matrix contains none of branch B's rows (branch B never
    // counted), and branch B sees quantity 0 for soap branch A holds 5 of.
    const stockB = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${tokenB}`);
    expect(stockB.status).toBe(200);
    const soapB = (stockB.body.data as { serviceId: number; quantity: number; hasCount: boolean }[]).find(
      (r) => r.serviceId === fx.itemSoap
    );
    expect(soapB?.quantity).toBe(0);
    expect(soapB?.hasCount).toBe(false);

    // And branch A's ledger never shows branch B's movement.
    const resA = await request(app)
      .get('/api/coin-movements?limit=100')
      .set('Authorization', `Bearer ${tokenA}`);
    const branchIdsA = new Set((resA.body.data as { branchId: number }[]).map((r) => r.branchId));
    for (const id of branchIdsA) expect(id).toBe(fx.branchA);
  }, 30_000);
});
