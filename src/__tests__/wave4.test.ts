/**
 * Wave 4 acceptance gate — shift recap (Android RekapShift) and shift
 * closures (Android TutupKasir).
 *
 * The assertions that matter:
 *
 *   * the recap mixes CASH + QRIS + piutang (bb_amount), EXCLUDES an order
 *     voided via an approved void (and its payments), and includes ACTIVE
 *     expenses of the branch+date (no shift link),
 *   * the per-cashier breakdown groups by createdById / receivedById with the
 *     user's name,
 *   * a closure stores the SERVER-recomputed recap (client numbers are never
 *     trusted), computes variance = physicalCash - cash, and a second close
 *     of the same (branch, date, shift) is a 409,
 *   * closures are immutable: no PUT, no DELETE,
 *   * tenant isolation: branch B cannot see branch A's recap or closures.
 *
 * Fixtures are private roles/branches/services/users/tokens, removed in
 * `afterAll` children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { jakartaBusinessDate, jakartaMinutesOfDay } from '../domain/shared/jakarta';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Wave4!Passw0rd';
const MINUTE_OF_DAY = jakartaMinutesOfDay();

/** `minutes` after midnight -> `HH:MM`. */
const hhmm = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/**
 * The window of `templateA` — a shift that has ALREADY ENDED, two minutes ago.
 *
 * A close is only accepted once the shift window is over, so a `00:00-23:59`
 * window would now be a 409 for most of the day. The window is therefore
 * computed from the Jakarta clock at fixture time: it opens at 00:00 and ends
 * two minutes before the suite runs.
 *
 * Midnight edge: two minutes before midnight is the PREVIOUS day, and a window
 * that ends before it starts is a midnight-CROSSING one, which the guard reads
 * as ending ~24h later — so the close would be refused. When the Jakarta clock
 * is within a few minutes of midnight the whole fixture (orders included, since
 * the recap is matched by business date + shift) moves to YESTERDAY instead.
 */
const SHIFT_START = '00:00';
const SHIFT_END = hhmm(((MINUTE_OF_DAY - 2) % 1440 + 1440) % 1440);
/** The business date this suite files everything under (see the midnight edge above). */
const SHIFT_DATE = MINUTE_OF_DAY < 5
  ? jakartaBusinessDate(new Date(Date.now() - 24 * 60 * 60 * 1000))
  : jakartaBusinessDate();

const email = (label: string) => `w4.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  cashierRole: number;
  ownerRole: number;
  cashierA: number;
  cashier2A: number;
  ownerA: number;
  cashierB: number;
  templateA: number;
  templateB: number;
  serviceKg: number;
}

const fx: Partial<Fixtures> = {};
const state: { closureId?: number } = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const cashierRole = await prisma.role.create({
    data: { name: `ROLE-W4-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.cashierRole = cashierRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['shiftTemplates', { canRead: true }],
    ['voidRequests', { canRead: true, canCreate: true }],
    ['expenses', { canRead: true, canCreate: true }],
    ['shiftClosures', { canRead: true, canCreate: true }],
    ['reports', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: cashierRole.id, menu, ...flags } });
  }

  const ownerRole = await prisma.role.create({
    data: { name: `ROLE-W4-OWNER-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.ownerRole = ownerRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['shiftTemplates', { canRead: true }],
    ['voidRequests', { canRead: true, canCreate: true, canUpdate: true }],
    ['expenses', { canRead: true, canCreate: true, canUpdate: true }],
    ['shiftClosures', { canRead: true, canCreate: true }],
    ['reports', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: ownerRole.id, menu, ...flags } });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-W4-A-${RUNU}`, name: `Wave4 Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-W4-B-${RUNU}`, name: `Wave4 Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number, roleId: number) =>
    prisma.user.create({
      data: {
        name: `Wave4 ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.cashierA = (await mkUser('kasira', branchA.id, cashierRole.id)).id;
  fx.cashier2A = (await mkUser('kasir2a', branchA.id, cashierRole.id)).id;
  fx.ownerA = (await mkUser('ownera', branchA.id, ownerRole.id)).id;
  fx.cashierB = (await mkUser('kasirb', branchB.id, cashierRole.id)).id;

  // An already-ENDED window: closing a shift requires its window to be over.
  const endedWindow = {
    startTime: new Date(`1970-01-01T${SHIFT_START}:00.000Z`),
    endTime: new Date(`1970-01-01T${SHIFT_END}:00.000Z`),
  };
  fx.templateA = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchA.id, name: `Shift A ${RUN}`, ...endedWindow, isActive: true },
    })
  ).id;
  fx.templateB = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchB.id, name: `Shift B ${RUN}`, ...endedWindow, isActive: true },
    })
  ).id;

  const kg = await prisma.service.create({
    data: {
      code: `W4-KG-${RUNU}`,
      name: `Wave4 Cuci ${RUN}`,
      category: 'SELF_SERVICE',
      unitType: 'KG',
      price: '10000.00',
      isActive: true,
    },
  });
  fx.serviceKg = kg.id;

  // ── Raw fixture data, written directly so the recap math is fully known ──
  // Order 1 (cashierA): total 10000, paid 10000 CASH (received by cashierA).
  // Order 2 (cashier2A): total 20000, paid 8000 QRIS (cashierA), bb 12000.
  // Order 3 (cashierA): total 10000, paid 10000 CASH — then VOIDED via an
  //   approved void: excluded from the recap entirely.
  // Expense: LISTRIK 50000 ACTIVE (+ one INACTIVE 99999 that must not count).
  const businessDate = new Date(`${SHIFT_DATE}T00:00:00.000Z`);

  const mkOrder = async (seq: number, createdBy: number, total: string, paid: string, bb: string) =>
    prisma.order.create({
      data: {
        branchId: branchA.id,
        code: `IST-${SHIFT_DATE.replaceAll('-', '')}-${String(seq).padStart(3, '0')}`,
        dailySeq: seq,
        businessDate,
        shiftId: fx.templateA as number,
        customerName: `Wave4 Cust ${seq}`,
        status: 'RECEIVED',
        subtotal: total,
        total,
        paidAmount: paid,
        bbAmount: bb,
        createdById: createdBy,
      },
    });

  const order1 = await mkOrder(1, fx.cashierA as number, '10000.00', '10000.00', '0.00');
  const order2 = await mkOrder(2, fx.cashier2A as number, '20000.00', '8000.00', '12000.00');
  const order3 = await mkOrder(3, fx.cashierA as number, '10000.00', '10000.00', '0.00');

  const mkPayment = (orderId: number, method: 'CASH' | 'QRIS', amount: string, receivedBy: number) =>
    prisma.payment.create({
      data: {
        branchId: branchA.id,
        orderId,
        shiftId: fx.templateA as number,
        method,
        amount,
        // CASH requires tendered/change (payments_cash_check); a drawer exact
        // payment tenders exactly the amount.
        tenderedAmount: method === 'CASH' ? amount : null,
        changeAmount: method === 'CASH' ? '0.00' : null,
        receivedById: receivedBy,
      },
    });

  await mkPayment(order1.id, 'CASH', '10000.00', fx.cashierA as number);
  await mkPayment(order2.id, 'QRIS', '8000.00', fx.cashierA as number);
  await mkPayment(order3.id, 'CASH', '10000.00', fx.cashierA as number);

  // Void order3 through the approved-void path so voided_at is stamped.
  const voidRequest = await prisma.voidRequest.create({
    data: {
      branchId: branchA.id,
      orderId: order3.id,
      reason: 'Salah nota',
      requestedBy: fx.cashierA as number,
      decision: 'APPROVED',
      decidedBy: fx.ownerA as number,
      decidedAt: new Date(),
    },
  });
  await prisma.order.update({
    where: { id: order3.id },
    data: { status: 'CANCELLED', voidedAt: new Date(), voidRequestId: voidRequest.id },
  });

  await prisma.expense.create({
    data: { branchId: branchA.id, category: 'LISTRIK', amount: '50000.00', recordedBy: fx.ownerA as number },
  });
  await prisma.expense.create({
    data: {
      branchId: branchA.id,
      category: 'GAS',
      amount: '99999.00',
      recordedBy: fx.ownerA as number,
      status: 'INACTIVE',
    },
  });

  // Branch B gets its own order so isolation is observable.
  await prisma.order.create({
    data: {
      branchId: branchB.id,
      code: `IST-${SHIFT_DATE.replaceAll('-', '')}-001`,
      dailySeq: 1,
      businessDate,
      shiftId: fx.templateB as number,
      customerName: 'Wave4 Branch B Cust',
      status: 'RECEIVED',
      subtotal: '77777.00',
      total: '77777.00',
      paidAmount: '77777.00',
      bbAmount: '0.00',
      createdById: fx.cashierB as number,
    },
  });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.order.updateMany({ where: { branchId: { in: branchIds } }, data: { voidRequestId: null } });
  await prisma.shiftClosure.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.expense.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.voidRequest.deleteMany({ where: { branchId: { in: branchIds } } });
  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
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
// 1. Live shift recap
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/reports/shift-recap', () => {
  it('computes cash/qris/receivable/expenses, excluding voided notas and INACTIVE expenses', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .get(`/api/reports/shift-recap?date=${SHIFT_DATE}&shiftTemplateId=${fx.templateA}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.date).toBe(SHIFT_DATE);
    expect(data.shift.id).toBe(fx.templateA);
    expect(data.shift.name).toContain('Shift A');
    expect(data.shift.startTime).toBe(SHIFT_START);
    expect(data.shift.endTime).toBe(SHIFT_END);

    // CASH 10000 (order1; order3's 10000 is voided out) — QRIS 8000 (order2).
    expect(Number(data.cash)).toBe(10000);
    expect(Number(data.qris)).toBe(8000);
    // Piutang: order2 bb 12000 only (order1 paid in full, order3 voided).
    expect(Number(data.receivable)).toBe(12000);
    // Expenses: LISTRIK 50000 ACTIVE; the INACTIVE 99999 never counts.
    expect(Number(data.expenses)).toBe(50000);
    // order1 + order2 — the voided order3 is excluded.
    expect(data.orderCount).toBe(2);
  }, 30_000);

  it('groups per cashier with names', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .get(`/api/reports/shift-recap?date=${SHIFT_DATE}&shiftTemplateId=${fx.templateA}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const perCashier = res.body.data.perCashier as {
      userId: number;
      name: string;
      cash: string;
      qris: string;
      orderCount: number;
    }[];

    // cashierA: created order1 (order3 voided), received CASH 10000 + QRIS 8000.
    const a = perCashier.find((row) => row.userId === fx.cashierA);
    expect(a).toBeDefined();
    expect(a?.name).toBe('Wave4 kasira');
    expect(Number(a?.cash)).toBe(10000);
    expect(Number(a?.qris)).toBe(8000);
    expect(a?.orderCount).toBe(1);

    // cashier2A: created order2, received nothing.
    const b = perCashier.find((row) => row.userId === fx.cashier2A);
    expect(b).toBeDefined();
    expect(b?.name).toBe('Wave4 kasir2a');
    expect(Number(b?.cash)).toBe(0);
    expect(Number(b?.qris)).toBe(0);
    expect(b?.orderCount).toBe(1);
  }, 30_000);

  it('404s on another branch\'s template and 400s on a malformed date', async () => {
    const token = await loginToken(email('kasira'));

    const foreign = await request(app)
      .get(`/api/reports/shift-recap?date=${SHIFT_DATE}&shiftTemplateId=${fx.templateB}`)
      .set('Authorization', `Bearer ${token}`);
    expect(foreign.status).toBe(404);

    const badDate = await request(app)
      .get(`/api/reports/shift-recap?date=30-11-2026&shiftTemplateId=${fx.templateA}`)
      .set('Authorization', `Bearer ${token}`);
    expect(badDate.status).toBe(400);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Shift closures (TutupKasir)
// ────────────────────────────────────────────────────────────────────────────
describe('shift closures', () => {
  it('closes the shift with the SERVER-recomputed recap and a computed variance', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/shift-closures')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessDate: SHIFT_DATE, shiftTemplateId: fx.templateA, physicalCash: '9500.00' });

    expect(res.status).toBe(201);
    const data = res.body.data;
    state.closureId = data.id as number;

    expect(data.branchId).toBe(fx.branchA);
    expect(data.businessDate).toBe(SHIFT_DATE);
    expect(data.shiftTemplateId).toBe(fx.templateA);
    expect(data.shiftName).toContain('Shift A');
    // Server-recomputed — same numbers as the live recap.
    expect(Number(data.cash)).toBe(10000);
    expect(Number(data.qris)).toBe(8000);
    expect(Number(data.receivable)).toBe(12000);
    expect(Number(data.expenses)).toBe(50000);
    expect(data.orderCount).toBe(2);
    // variance = 9500 - 10000 = -500.
    expect(Number(data.physicalCash)).toBe(9500);
    expect(Number(data.variance)).toBe(-500);
    expect(data.closedBy).toBe(fx.cashierA);
    expect(data.closedByName).toBe('Wave4 kasira');
    // The snapshot froze the full rekap, per-cashier included.
    expect(data.snapshot.orderCount).toBe(2);
    expect((data.snapshot.perCashier as unknown[]).length).toBe(2);
  }, 30_000);

  it('refuses a second closure of the same branch+date+shift (409)', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/shift-closures')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessDate: SHIFT_DATE, shiftTemplateId: fx.templateA, physicalCash: '0.00' });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/already closed/);
  }, 30_000);

  it('lists and reads the closure (scoped, paginated)', async () => {
    const token = await loginToken(email('ownera'));

    const list = await request(app)
      .get(`/api/shift-closures?from=${SHIFT_DATE}&to=${SHIFT_DATE}`)
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    const ids = (list.body.data as { id: number }[]).map((row) => row.id);
    expect(ids).toContain(state.closureId);
    expect(list.body.meta.total).toBeGreaterThanOrEqual(1);

    const detail = await request(app)
      .get(`/api/shift-closures/${state.closureId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(detail.status).toBe(200);
    expect(detail.body.data.id).toBe(state.closureId);
    expect(Number(detail.body.data.cash)).toBe(10000);
  }, 30_000);

  it('has no update and no delete route (immutable history)', async () => {
    const token = await loginToken(email('ownera'));

    const put = await request(app)
      .put(`/api/shift-closures/${state.closureId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ physicalCash: '1' });
    expect([404, 405]).toContain(put.status);

    const del = await request(app)
      .delete(`/api/shift-closures/${state.closureId}`)
      .set('Authorization', `Bearer ${token}`);
    expect([404, 405]).toContain(del.status);
  }, 30_000);

  it('refuses a closure payload that smuggles takings or branchId (400)', async () => {
    const token = await loginToken(email('kasira'));

    for (const body of [
      { businessDate: SHIFT_DATE, shiftTemplateId: fx.templateA, physicalCash: '0.00', cash: '1' },
      { businessDate: SHIFT_DATE, shiftTemplateId: fx.templateA, physicalCash: '0.00', branchId: fx.branchB },
      { businessDate: 'today', shiftTemplateId: fx.templateA, physicalCash: '0.00' },
    ]) {
      const res = await request(app).post('/api/shift-closures').set('Authorization', `Bearer ${token}`).send(body);
      expect(res.status).toBe(400);
    }
  }, 30_000);

  it('keeps branch A\'s closures and recap invisible from branch B', async () => {
    const token = await loginToken(email('kasirb'));

    const list = await request(app).get('/api/shift-closures?limit=100').set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    const ids = (list.body.data as { id: number }[]).map((row) => row.id);
    expect(ids).not.toContain(state.closureId);

    const detail = await request(app)
      .get(`/api/shift-closures/${state.closureId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(detail.status).toBe(404);

    // Branch B's own recap sees only its own order (77777 paid... actually
    // unpaid — created directly with paidAmount set, but no Payment rows, so
    // cash/qris are 0 and the receivable is 0 because bbAmount is 0).
    const recap = await request(app)
      .get(`/api/reports/shift-recap?date=${SHIFT_DATE}&shiftTemplateId=${fx.templateB}`)
      .set('Authorization', `Bearer ${token}`);
    expect(recap.status).toBe(200);
    expect(recap.body.data.orderCount).toBe(1);
    expect(Number(recap.body.data.cash)).toBe(0);
    expect(Number(recap.body.data.qris)).toBe(0);
  }, 30_000);
});
