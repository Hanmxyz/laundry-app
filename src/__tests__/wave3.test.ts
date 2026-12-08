/**
 * Wave 3 acceptance gate — void requests (Android PermintaanVoid) and expenses
 * (Android Pengeluaran).
 *
 * The assertions that matter:
 *
 *   * a cashier files a void request on a RECEIVED/PROCESSING nota; a second
 *     PENDING request on the same order is a 409,
 *   * a CANCELLED or PICKED_UP nota refuses a void request (409),
 *   * only an owner-equivalent (canUpdate on voidRequests) decides, and a
 *     requester can NEVER decide their own request (403),
 *   * APPROVED flips the order to CANCELLED and stamps voided_at +
 *     void_request_id on it; REJECTED leaves the order untouched,
 *   * expenses: create / list (scoped, ?from&to&category) / PATCH status —
 *     no PUT, no DELETE, and a non-positive amount is a 400,
 *   * tenant isolation: branch B cannot see or touch branch A's rows (404).
 *
 * Fixtures are private roles/branches/services/users/tokens, removed in
 * `afterAll` children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Wave3!Passw0rd';

const email = (label: string) => `w3.${label}.${RUN}@test.local`;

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
  serviceKg: number;
}

const fx: Partial<Fixtures> = {};

const state: { order1?: number; order2?: number; vr1?: number; expense1?: number } = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // Cashier: read+create on voidRequests, create+read on expenses — no decide.
  const cashierRole = await prisma.role.create({
    data: { name: `ROLE-W3-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.cashierRole = cashierRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['shiftTemplates', { canRead: true }],
    ['voidRequests', { canRead: true, canCreate: true }],
    ['expenses', { canRead: true, canCreate: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({
      data: { roleId: cashierRole.id, menu, ...flags },
    });
  }

  // Owner: additionally canUpdate on voidRequests + expenses.
  const ownerRole = await prisma.role.create({
    data: { name: `ROLE-W3-OWNER-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.ownerRole = ownerRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['shiftTemplates', { canRead: true }],
    ['voidRequests', { canRead: true, canCreate: true, canUpdate: true }],
    ['expenses', { canRead: true, canCreate: true, canUpdate: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({
      data: { roleId: ownerRole.id, menu, ...flags },
    });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-W3-A-${RUNU}`, name: `Wave3 Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-W3-B-${RUNU}`, name: `Wave3 Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number, roleId: number) =>
    prisma.user.create({
      data: {
        name: `Wave3 ${label}`,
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

  const allDay = { startTime: new Date('1970-01-01T00:00:00.000Z'), endTime: new Date('1970-01-01T23:59:00.000Z') };

  fx.templateA = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchA.id, name: `Shift A ${RUN}`, ...allDay, isActive: true },
    })
  ).id;
  fx.templateB = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchB.id, name: `Shift B ${RUN}`, ...allDay, isActive: true },
    })
  ).id;

  const kg = await prisma.service.create({
    data: {
      code: `W3-KG-${RUNU}`,
      name: `Wave3 Cuci ${RUN}`,
      // FULL_SERVICE: void requests only accept RECEIVED/PROCESSING notas,
      // and SELF_SERVICE-only notas are born DONE (instant-DONE, Wave 12).
      category: 'FULL_SERVICE',
      unitType: 'KG',
      price: '7000.00',
      isActive: true,
    },
  });
  fx.serviceKg = kg.id;
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  // Children before parents — every FK here is ON DELETE RESTRICT. Clear the
  // orders -> void_requests self link first: orders.void_request_id is
  // RESTRICT, so an approved-void order must release its request before the
  // request row can go.
  await prisma.order.updateMany({
    where: { branchId: { in: branchIds } },
    data: { voidRequestId: null },
  });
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
// 1. Filing a void request
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/orders/:id/void-requests', () => {
  it('files a request on a RECEIVED nota and lists it as PENDING', async () => {
    const token = await loginToken(email('kasira'));

    const order = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({ customerName: 'Bu Void', items: [{ serviceId: fx.serviceKg, qty: '2' }] });
    expect(order.status).toBe(201);
    state.order1 = order.body.data.id as number;

    const res = await request(app)
      .post(`/api/orders/${state.order1}/void-requests`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Salah input berat' });

    expect(res.status).toBe(201);
    expect(res.body.data.decision).toBe('PENDING');
    expect(res.body.data.orderId).toBe(state.order1);
    expect(res.body.data.reason).toBe('Salah input berat');
    expect(res.body.data.requestedBy).toBe(fx.cashierA);
    state.vr1 = res.body.data.id as number;

    const list = await request(app)
      .get('/api/void-requests?status=PENDING')
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    const ids = (list.body.data as { id: number }[]).map((row) => row.id);
    expect(ids).toContain(state.vr1);
  }, 30_000);

  it('refuses a second PENDING request on the same order (409)', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post(`/api/orders/${state.order1}/void-requests`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Coba lagi' });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/PENDING/);
  }, 30_000);

  it('refuses a void request on another branch\'s order (404)', async () => {
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .post(`/api/orders/${state.order1}/void-requests`)
      .set('Authorization', `Bearer ${token}`)
      .send({ reason: 'Bukan nota saya' });

    expect(res.status).toBe(404);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Deciding
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/void-requests/:id/decide', () => {
  it('refuses the decision by a cashier without canUpdate (403)', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post(`/api/void-requests/${state.vr1}/decide`)
      .set('Authorization', `Bearer ${token}`)
      .send({ decision: 'APPROVED' });

    expect(res.status).toBe(403);
  }, 30_000);

  it('refuses a requester deciding their own request (403)', async () => {
    // The owner files their own request, then tries to approve it.
    const ownerToken = await loginToken(email('ownera'));
    const cashierToken = await loginToken(email('kasira'));

    const order = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ customerName: 'Self Approve', items: [{ serviceId: fx.serviceKg, qty: '1' }] });
    expect(order.status).toBe(201);
    const orderId = order.body.data.id as number;

    const filed = await request(app)
      .post(`/api/orders/${orderId}/void-requests`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ reason: 'Mau approve sendiri' });
    expect(filed.status).toBe(201);
    const ownRequestId = filed.body.data.id as number;

    const res = await request(app)
      .post(`/api/void-requests/${ownRequestId}/decide`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ decision: 'APPROVED' });

    expect(res.status).toBe(403);
    expect(String(res.body.error.message)).toMatch(/own void request/);

    // Clean up: cashier rejects it so the fixture rows stay consistent.
    const cleanup = await request(app)
      .post(`/api/void-requests/${ownRequestId}/decide`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ decision: 'REJECTED' });
    // Cashier has no canUpdate — ask the owner to reject? No: separation of
    // duties blocks only the requester, so a SECOND owner would decide. We do
    // not have one, so delete the fixture directly.
    expect(cleanup.status).toBe(403);
    await prisma.voidRequest.delete({ where: { id: ownRequestId } });
    await prisma.orderItem.deleteMany({ where: { orderId } });
    await prisma.order.delete({ where: { id: orderId } });
  }, 30_000);

  it('APPROVED flips the order to CANCELLED and stamps voided_at', async () => {
    const ownerToken = await loginToken(email('ownera'));
    const cashierToken = await loginToken(email('kasira'));

    const res = await request(app)
      .post(`/api/void-requests/${state.vr1}/decide`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ decision: 'APPROVED' });

    expect(res.status).toBe(200);
    expect(res.body.data.decision).toBe('APPROVED');
    expect(res.body.data.decidedBy).toBe(fx.ownerA);
    expect(res.body.data.decidedAt).toBeTruthy();

    const order = await prisma.order.findUnique({ where: { id: state.order1 as number } });
    expect(order?.status).toBe('CANCELLED');
    expect(order?.voidedAt).toBeTruthy();
    expect(order?.voidRequestId).toBe(state.vr1);

    // A decided request cannot be decided again.
    const again = await request(app)
      .post(`/api/void-requests/${state.vr1}/decide`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ decision: 'REJECTED' });
    expect(again.status).toBe(409);

    // And a void request on a CANCELLED order is refused.
    const late = await request(app)
      .post(`/api/orders/${state.order1}/void-requests`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ reason: 'Terlambat' });
    expect(late.status).toBe(409);
  }, 30_000);

  it('REJECTED leaves the order untouched and frees the slot', async () => {
    const ownerToken = await loginToken(email('ownera'));
    const cashierToken = await loginToken(email('kasira'));

    const order = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ customerName: 'Bu Tolak', items: [{ serviceId: fx.serviceKg, qty: '1' }] });
    expect(order.status).toBe(201);
    state.order2 = order.body.data.id as number;

    const filed = await request(app)
      .post(`/api/orders/${state.order2}/void-requests`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ reason: 'Coba void' });
    expect(filed.status).toBe(201);

    const res = await request(app)
      .post(`/api/void-requests/${filed.body.data.id}/decide`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ decision: 'REJECTED' });

    expect(res.status).toBe(200);
    expect(res.body.data.decision).toBe('REJECTED');

    const stored = await prisma.order.findUnique({ where: { id: state.order2 } });
    expect(stored?.status).toBe('RECEIVED');
    expect(stored?.voidedAt).toBeNull();

    // The slot is free: a new request can be filed on the same order.
    const again = await request(app)
      .post(`/api/orders/${state.order2}/void-requests`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ reason: 'Kedua kalinya' });
    expect(again.status).toBe(201);
    await prisma.voidRequest.delete({ where: { id: again.body.data.id } });
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Expenses
// ────────────────────────────────────────────────────────────────────────────
describe('expenses CRUD', () => {
  it('records an expense and lists it', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'LISTRIK', amount: '150000.50', note: 'Token PLN November' });

    expect(res.status).toBe(201);
    expect(Number(res.body.data.amount)).toBe(150000.5);
    expect(res.body.data.status).toBe('ACTIVE');
    expect(res.body.data.branchId).toBe(fx.branchA);
    expect(res.body.data.recordedBy).toBe(fx.cashierA);
    state.expense1 = res.body.data.id as number;

    const list = await request(app)
      .get('/api/expenses?category=LISTRIK')
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    const ids = (list.body.data as { id: number }[]).map((row) => row.id);
    expect(ids).toContain(state.expense1);
  }, 30_000);

  it('refuses a non-positive amount and a client branchId (400)', async () => {
    const token = await loginToken(email('kasira'));

    for (const body of [
      { category: 'AIR', amount: '0' },
      { category: 'AIR', amount: '-5000' },
      { category: 'AIR', amount: '5000', branchId: fx.branchB },
    ]) {
      const res = await request(app).post('/api/expenses').set('Authorization', `Bearer ${token}`).send(body);
      expect(res.status).toBe(400);
    }
  }, 30_000);

  it('PATCH status voids the line; there is no DELETE and no PUT', async () => {
    const ownerToken = await loginToken(email('ownera'));
    const cashierToken = await loginToken(email('kasira'));

    // A cashier cannot void an expense (no canUpdate).
    const forbidden = await request(app)
      .patch(`/api/expenses/${state.expense1}/status`)
      .set('Authorization', `Bearer ${cashierToken}`)
      .send({ status: 'INACTIVE' });
    expect(forbidden.status).toBe(403);

    const res = await request(app)
      .patch(`/api/expenses/${state.expense1}/status`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ status: 'INACTIVE' });
    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('INACTIVE');

    // Default list hides it; ?status=INACTIVE shows it.
    const active = await request(app).get('/api/expenses').set('Authorization', `Bearer ${ownerToken}`);
    expect((active.body.data as { id: number }[]).map((row) => row.id)).not.toContain(state.expense1);
    const inactive = await request(app)
      .get('/api/expenses?status=INACTIVE')
      .set('Authorization', `Bearer ${ownerToken}`);
    expect((inactive.body.data as { id: number }[]).map((row) => row.id)).toContain(state.expense1);

    const del = await request(app).delete(`/api/expenses/${state.expense1}`).set('Authorization', `Bearer ${ownerToken}`);
    expect([404, 405]).toContain(del.status);
    const put = await request(app)
      .put(`/api/expenses/${state.expense1}`)
      .set('Authorization', `Bearer ${ownerToken}`)
      .send({ category: 'GAS' });
    expect([404, 405]).toContain(put.status);
  }, 30_000);

  it('keeps branch A\'s expenses invisible and untouchable from branch B', async () => {
    const token = await loginToken(email('kasirb'));

    const list = await request(app).get('/api/expenses?limit=100&status=INACTIVE').set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    const ids = (list.body.data as { id: number }[]).map((row) => row.id);
    expect(ids).not.toContain(state.expense1);

    const detail = await request(app).get(`/api/expenses/${state.expense1}`).set('Authorization', `Bearer ${token}`);
    expect(detail.status).toBe(404);

    const created = await request(app)
      .post('/api/expenses')
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'GAS', amount: '75000' });
    expect(created.status).toBe(201);
    expect(created.body.data.branchId).toBe(fx.branchB);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Void-request list tenancy
// ────────────────────────────────────────────────────────────────────────────
describe('void-request list tenancy', () => {
  it('branch B does not see branch A\'s requests', async () => {
    const token = await loginToken(email('kasirb'));

    const res = await request(app)
      .get('/api/void-requests?limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const ids = (res.body.data as { id: number }[]).map((row) => row.id);
    expect(ids).not.toContain(state.vr1);

    const detail = await request(app)
      .get(`/api/void-requests/${state.vr1}`)
      .set('Authorization', `Bearer ${token}`);
    expect(detail.status).toBe(404);
  }, 30_000);
});
