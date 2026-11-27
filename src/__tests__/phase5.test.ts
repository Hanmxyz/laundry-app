/**
 * Phase 5 acceptance gate — cashier shifts and the accessory opname.
 *
 * This is the suite that proves the handwritten sheet's three columns are now
 * DERIVED rather than typed: `Stok` (openingQty) is snapshotted at open, `Sisa` is
 * the live shelf at close, and `Jual` is their difference. Nothing in the payload
 * can set them.
 *
 * The assertions that matter:
 *   * `openingQty` cannot be supplied by a client — the schema is strict, and the
 *     value is read from `branch_stocks` inside the transaction,
 *   * a second OPEN shift per branch is refused by the APPLICATION (409) and by
 *     the DATABASE (generated column + unique index),
 *   * the carry-forward chain holds: shift N's closing becomes shift N+1's opening,
 *   * a count that disagrees with the shelf moves the shelf and files an
 *     ADJUSTMENT whose arithmetic the database itself validates.
 *
 * Fixtures are private roles/branches/products/tokens and are removed in
 * `afterAll`, children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { Prisma } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Phase5!Passw0rd';

const email = (label: string) => `p5.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  role: number;
  userA: number;
  userB: number;
  product1: number;
  product2: number;
}

const fx: Partial<Fixtures> = {};

/** Shift and line ids the later tests chain off. */
const state: { shift1?: number; shift2?: number; shift3?: number } = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

/** Phase 6 will do this through an order; here it stands in for a sale. */
async function sellFromShelf(branchId: number, productId: number, newQuantity: number): Promise<void> {
  await prisma.branchStock.update({
    where: { branchId_productId: { branchId, productId } },
    data: { quantity: newQuantity },
  });
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // The cashier's grants, mirrored from the seeded KASIR role: shifts RCU,
  // branch stock read-only.
  const role = await prisma.role.create({
    data: { name: `ROLE-P5-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['shifts', 'branchStock', 'stockMovements', 'products'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: menu === 'shifts' || menu === 'stockMovements',
        canUpdate: menu === 'shifts',
      },
    });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-P5-A-${RUNU}`, name: `Phase5 Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-P5-B-${RUNU}`, name: `Phase5 Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number) =>
    prisma.user.create({
      data: {
        name: `Phase5 ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId,
      },
    });

  fx.userA = (await mkUser('kasira', branchA.id)).id;
  fx.userB = (await mkUser('kasirb', branchB.id)).id;

  // The sheet's first-shift numbers: Sabun 149, Downy 276.
  const p1 = await prisma.product.create({
    data: {
      code: `P5-P1-${RUNU}`,
      name: `Phase5 Sabun ${RUN}`,
      unit: 'pcs',
      price: '1000.00',
      minStock: 5,
      status: 'ACTIVE',
    },
  });
  const p2 = await prisma.product.create({
    data: {
      code: `P5-P2-${RUNU}`,
      name: `Phase5 Downy ${RUN}`,
      unit: 'pcs',
      price: '1000.00',
      minStock: 5,
      status: 'ACTIVE',
    },
  });
  fx.product1 = p1.id;
  fx.product2 = p2.id;

  await prisma.branchStock.create({
    data: { branchId: branchA.id, productId: p1.id, quantity: 149 },
  });
  await prisma.branchStock.create({
    data: { branchId: branchA.id, productId: p2.id, quantity: 276 },
  });
}, 60_000);

afterAll(async () => {
  const productIds = [fx.product1, fx.product2].filter((id): id is number => typeof id === 'number');
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  // Children before parents — every FK in this phase is ON DELETE RESTRICT.
  await prisma.stockMovement.deleteMany({
    where: { OR: [{ productId: { in: productIds } }, { branchId: { in: branchIds } }] },
  });
  await prisma.stockOpnameLine.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftSession.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.product.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Opening a shift snapshots the shelf
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/shifts/open', () => {
  it('opens shift 1 and snapshots branch_stocks as openingQty', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${token}`)
      .send({ openingCash: 500_000, openingNote: 'Shift 1, Rina' });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('OPEN');
    expect(res.body.data.shiftNo).toBe(1);
    expect(res.body.data.businessDate).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(res.body.data.openingCash).toBe('500000');

    const lines = res.body.data.lines as { productId: number; openingQty: number }[];
    const p1 = lines.find((l) => l.productId === fx.product1);
    const p2 = lines.find((l) => l.productId === fx.product2);

    // `Stok`: the shelf at open, read by the server, not typed by the client.
    expect(p1?.openingQty).toBe(149);
    expect(p2?.openingQty).toBe(276);

    state.shift1 = res.body.data.id as number;
  }, 30_000);

  it('refuses a client-supplied openingQty — the starting point is not negotiable', async () => {
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${token}`)
      .send({ openingCash: 0, openingQty: 9999 });

    // Strict schema: an unknown key is refused outright, so there is no code path
    // through which a shift could begin from a number the client chose.
    expect(res.status).toBe(400);

    const count = await prisma.shiftSession.count({ where: { branchId: fx.branchB } });
    expect(count).toBe(0);
  }, 30_000);

  it('refuses a SECOND open shift in the same branch — 409', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${token}`)
      .send({ openingCash: 0 });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/still OPEN/i);
  }, 30_000);

  it('is also refused by the DATABASE when the application check is bypassed', async () => {
    // A different business date isolates the generated-column index from the
    // (branch, date, shift_no) key, so this can only fail on "one OPEN per branch".
    await expect(
      prisma.shiftSession.create({
        data: {
          branchId: fx.branchA as number,
          shiftNo: 99,
          businessDate: new Date('2000-01-01T00:00:00.000Z'),
          status: 'OPEN',
          openingCash: 0,
        },
      })
    ).rejects.toBeInstanceOf(Prisma.PrismaClientKnownRequestError);
  }, 30_000);

  it('reports the open shift through GET /api/shifts/current', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .get('/api/shifts/current')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(state.shift1);
    expect(res.body.data.status).toBe('OPEN');
  }, 30_000);

  it('returns data:null (200, not 404) for a branch with no open shift', async () => {
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .get('/api/shifts/current')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data).toBeNull();
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Counting, then closing
// ────────────────────────────────────────────────────────────────────────────
describe('opname + close', () => {
  it('records a counted quantity on one line', async () => {
    const token = await loginToken(email('kasira'));

    // 20 Sabun sold during the shift: the shelf is now 129, the count agrees.
    await sellFromShelf(fx.branchA as number, fx.product1 as number, 129);

    const res = await request(app)
      .put(`/api/shifts/${state.shift1}/opname/${fx.product1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ closingQty: 129 });

    expect(res.status).toBe(200);
    expect(res.body.data.closingQty).toBe(129);
    expect(res.body.data.openingQty).toBe(149);
  }, 30_000);

  it('derives Jual and selisih at close, and seals the cash variance', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post(`/api/shifts/${state.shift1}/close`)
      .set('Authorization', `Bearer ${token}`)
      .send({ closingCash: 480_000, closingNote: 'Tutup shift 1' });

    expect(res.status).toBe(200);

    const shift = res.body.data.shift;
    expect(shift.status).toBe('CLOSED');
    expect(shift.cashExpected).toBe('500000');
    expect(shift.cashVariance).toBe('-20000');

    const lines = shift.lines as {
      productId: number;
      soldQty: number;
      closingQty: number;
      difference: number;
    }[];

    const p1 = lines.find((l) => l.productId === fx.product1);
    // `Jual` = Stok - Sisa = 149 - 129 = 20, derived, never sent.
    expect(p1?.soldQty).toBe(20);
    expect(p1?.difference).toBe(0);

    const p2 = lines.find((l) => l.productId === fx.product2);
    // Nobody counted Downy: finalised at the shelf, and reported as assumed.
    expect(p2?.closingQty).toBe(276);
    expect(p2?.difference).toBe(0);

    expect(res.body.data.assumedUnchanged).toBe(1);
    expect(res.body.data.adjustments).toHaveLength(0);
  }, 30_000);

  it('refuses to close an already CLOSED shift — a closed shift is history', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post(`/api/shifts/${state.shift1}/close`)
      .set('Authorization', `Bearer ${token}`)
      .send({ closingCash: 0 });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/already CLOSED/i);
  }, 30_000);

  it('refuses an opname write on a CLOSED shift — 404', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .put(`/api/shifts/${state.shift1}/opname/${fx.product1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ closingQty: 1 });

    expect(res.status).toBe(404);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. The carry-forward chain: 149 -> 129 -> 99
// ────────────────────────────────────────────────────────────────────────────
describe('the shelf chain across consecutive shifts', () => {
  it('opens shift 2 from the shelf shift 1 left behind', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${token}`)
      .send({ openingCash: 200_000 });

    expect(res.status).toBe(201);
    expect(res.body.data.shiftNo).toBe(2);

    const p1 = (res.body.data.lines as { productId: number; openingQty: number }[]).find(
      (l) => l.productId === fx.product1
    );
    // Shift 1 closed at 129, so shift 2 STARTS at 129. No typing involved.
    expect(p1?.openingQty).toBe(129);

    state.shift2 = res.body.data.id as number;
  }, 30_000);

  it('adjusts the shelf when the count disagrees, and files a matching movement', async () => {
    const token = await loginToken(email('kasira'));

    // 30 sold -> shelf 99, but the hand count finds only 97: two went missing.
    await sellFromShelf(fx.branchA as number, fx.product1 as number, 99);

    await request(app)
      .put(`/api/shifts/${state.shift2}/opname/${fx.product1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ closingQty: 97 })
      .expect(200);

    const res = await request(app)
      .post(`/api/shifts/${state.shift2}/close`)
      .set('Authorization', `Bearer ${token}`)
      .send({ closingCash: 200_000 });

    expect(res.status).toBe(200);

    const p1 = (res.body.data.shift.lines as {
      productId: number;
      soldQty: number;
      difference: number;
    }[]).find((l) => l.productId === fx.product1);

    expect(p1?.soldQty).toBe(30);
    expect(p1?.difference).toBe(-2);

    // The shelf now reflects what the hand found, not what the system assumed.
    const stock = await prisma.branchStock.findUnique({
      where: {
        branchId_productId: {
          branchId: fx.branchA as number,
          productId: fx.product1 as number,
        },
      },
    });
    expect(stock?.quantity).toBe(97);

    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, productId: fx.product1, type: 'ADJUSTMENT' },
      orderBy: { id: 'desc' },
    });
    expect(movement?.quantity).toBe(-2);
    expect(movement?.quantityBefore).toBe(99);
    expect(movement?.quantityAfter).toBe(97);
    // The database CHECK constraint would have rejected a lying row, so its
    // presence is itself the arithmetic proof.
    expect((movement?.quantityBefore ?? 0) + (movement?.quantity ?? 0)).toBe(movement?.quantityAfter);
  }, 30_000);

  it('opens shift 3 from the corrected shelf', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/shifts/open')
      .set('Authorization', `Bearer ${token}`)
      .send({ openingCash: 0 });

    expect(res.status).toBe(201);
    expect(res.body.data.shiftNo).toBe(3);

    const p1 = (res.body.data.lines as { productId: number; openingQty: number }[]).find(
      (l) => l.productId === fx.product1
    );
    // 149 -> 129 -> 97: each shift inherits exactly what the previous one sealed.
    expect(p1?.openingQty).toBe(97);

    state.shift3 = res.body.data.id as number;
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Tenancy
// ────────────────────────────────────────────────────────────────────────────
describe('shifts are branch-isolated', () => {
  it('returns 404 when another branch reads the shift by id', async () => {
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .get(`/api/shifts/${state.shift1}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
  }, 30_000);

  it('returns 404 when another branch tries to close it', async () => {
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .post(`/api/shifts/${state.shift1}/close`)
      .set('Authorization', `Bearer ${token}`)
      .send({ closingCash: 0 });

    expect(res.status).toBe(404);

    // Still open, untouched.
    const row = await prisma.shiftSession.findUnique({ where: { id: state.shift1 as number } });
    expect(row?.status).toBe('CLOSED');
    expect(row?.branchId).toBe(fx.branchA);
  }, 30_000);

  it('lists only the caller branch shifts', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .get('/api/shifts?limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const branchIds = new Set((res.body.data as { branchId: number }[]).map((s) => s.branchId));
    expect(branchIds.size).toBe(1);
    expect(branchIds.has(fx.branchA as number)).toBe(true);
  }, 30_000);
});
