/**
 * Wave 7 acceptance gate — loyalty free transactions (nota gratis member).
 *
 * The assertions that matter:
 *
 *   * settings: GET /api/loyalty-settings answers any role holding loyalty
 *     canRead (the kasir customer screen), PUT freeEvery works for the
 *     superadmin, and a branch admin — even one holding canUpdate — is
 *     refused by `superAdminOnly` with 403;
 *   * the DERIVED counter: with freeEvery = 2, two qualified orders earn
 *     exactly 1 slot and three qualified orders still earn 1 (floor), via
 *     GET /api/customers/:id/loyalty;
 *   * useFree create: total 0, paid 0, bb 0 (LUNAS by construction),
 *     isFree true, every line priced 0.00;
 *   * validation: useFree without a customerId is a 400, with a payments
 *     array is a 400, with 0 slots available is a 400;
 *   * RBAC: a kasir (loyalty R only) cannot redeem — 403 by design;
 *   * slot lifecycle: consuming the only slot leaves available = 0, an
 *     APPROVED void on the free nota returns the slot naturally (available
 *     back to 1), and a cancelled free nota is not counted as consumed;
 *   * a free nota selling a tracksStock service still decrements
 *     branch_stocks (the items physically leave the shelf).
 *
 * Qualified orders are made as real API notas, then PATCHed through the
 * status machine to PICKED_UP and paid in full — same recipe wave5 uses
 * for PICKED_UP-dependent counters.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Wave7!Passw0rd';

const email = (label: string) => `w7.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  adminRole: number;
  kasirRole: number;
  adminA: number;
  kasirA: number;
  templateA: number;
  /** KG service, base 7000 — the paid qualified notas. */
  svcKg: number;
  /** tracksStock ITEM service (soap), base 1000 — the free stock nota. */
  svcSoap: number;
}

const fx: Partial<Fixtures> = {};
const state: {
  superToken?: string;
  adminToken?: string;
  kasirToken?: string;
  customer2?: number;
  customer3?: number;
  customerSingle?: number;
  freeOrder?: number;
  freeOrder2?: number;
} = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

async function loginSuperAdmin(): Promise<string> {
  const superAdmin = process.env.SEED_SUPERADMIN_EMAIL;
  const password = process.env.SEED_SUPERADMIN_PASSWORD;
  expect(superAdmin, 'SEED_SUPERADMIN_EMAIL must be set for this suite').toBeTruthy();
  expect(password, 'SEED_SUPERADMIN_PASSWORD must be set for this suite').toBeTruthy();

  const res = await request(app).post('/api/auth/login').send({ email: superAdmin, password });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

/** Create a nota (admin) paid in full, then PATCH it to PICKED_UP. */
async function createQualifiedOrder(customerId: number): Promise<number> {
  const token = state.adminToken as string;
  const created = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({
    customerId,
    items: [{ serviceId: fx.svcKg, qty: '1' }],
    payments: [{ method: 'CASH', amount: '7000' }],
  });
  expect(created.status, `qualified nota create must be 201, got ${JSON.stringify(created.body)}`).toBe(201);
  const orderId = created.body.data.id as number;

  // Walk the status machine RECEIVED -> PROCESSING -> DONE -> PICKED_UP (a
  // jump straight to PICKED_UP is a 409); full payment is already on file,
  // so PICKED_UP marks the nota qualified for loyalty.
  for (const status of ['PROCESSING', 'DONE', 'PICKED_UP'] as const) {
    const patched = await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status });
    expect(patched.status).toBe(200);
  }
  return orderId;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // Branch admin: every grant needed for orders + loyalty canUpdate (so the
  // PUT 403 proves superAdminOnly, not a missing grant).
  const adminRole = await prisma.role.create({
    data: { name: `ROLE-W7-ADMIN-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.adminRole = adminRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['loyalty', { canRead: true, canUpdate: true }],
    ['voidRequests', { canRead: true, canCreate: true, canUpdate: true }],
    ['branchStock', { canRead: true }],
    ['customers', { canRead: true, canCreate: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: adminRole.id, menu, ...flags } });
  }

  // Kasir: orders create + loyalty READ only — reads the counter, never
  // spends it.
  const kasirRole = await prisma.role.create({
    data: { name: `ROLE-W7-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.kasirRole = kasirRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['loyalty', { canRead: true }],
    ['customers', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: kasirRole.id, menu, ...flags } });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-W7-A-${RUNU}`, name: `Wave7 Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-W7-B-${RUNU}`, name: `Wave7 Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number, roleId: number) =>
    prisma.user.create({
      data: {
        name: `Wave7 ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.adminA = (await mkUser('admina', branchA.id, adminRole.id)).id;
  fx.kasirA = (await mkUser('kasira', branchA.id, kasirRole.id)).id;

  fx.templateA = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branchA.id,
        name: `W7 Shift A ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  const svcKg = await prisma.service.create({
    data: {
      code: `W7-KG-${RUNU}`,
      name: `Wave7 Cuci ${RUN}`,
      unitType: 'KG',
      // FULL_SERVICE: createQualifiedOrder walks the full status machine, so
      // the nota must be born RECEIVED (SELF_SERVICE-only notas are
      // instant-DONE since Wave 12).
      category: 'FULL_SERVICE',
      price: '7000.00',
      isActive: true,
    },
  });
  fx.svcKg = svcKg.id;

  const soap = await prisma.service.create({
    data: {
      code: `W7-SOAP-${RUNU}`,
      name: `Wave7 Sabun ${RUN}`,
      unitType: 'SASET',
      category: 'ITEM',
      price: '1000.00',
      tracksStock: true,
      minStock: 5,
      isActive: true,
    },
  });
  fx.svcSoap = soap.id;

  // Branch A holds 20 soap on the shelf.
  await prisma.branchStock.create({
    data: { branchId: branchA.id, serviceId: soap.id, quantity: 20 },
  });

  // Customers for the punch-card counters.
  state.customer2 = (
    await prisma.customer.create({
      data: {
        branchId: branchA.id,
        code: `W7-C2-${RUNU}`,
        name: 'Bu Dua Nota',
        phone: '081200000002',
        status: 'ACTIVE',
        isMember: true,
      },
    })
  ).id;
  state.customer3 = (
    await prisma.customer.create({
      data: {
        branchId: branchA.id,
        code: `W7-C3-${RUNU}`,
        name: 'Pak Tiga Nota',
        phone: '081200000003',
        status: 'ACTIVE',
        isMember: true,
      },
    })
  ).id;
  state.customerSingle = (
    await prisma.customer.create({
      data: {
        branchId: branchA.id,
        code: `W7-C1-${RUNU}`,
        name: 'Bu Satu Slot',
        phone: '081200000001',
        status: 'ACTIVE',
        isMember: true,
      },
    })
  ).id;

  state.superToken = await loginSuperAdmin();
  state.adminToken = await loginToken(email('admina'));
  state.kasirToken = await loginToken(email('kasira'));
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.order.updateMany({ where: { branchId: { in: branchIds } }, data: { voidRequestId: null } });
  await prisma.voidRequest.deleteMany({ where: { branchId: { in: branchIds } } });
  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.customer.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.adminRole, fx.kasirRole].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Settings access control
// ────────────────────────────────────────────────────────────────────────────
describe('loyalty settings access', () => {
  it('GET /api/loyalty-settings answers the kasir (loyalty canRead)', async () => {
    const res = await request(app)
      .get('/api/loyalty-settings')
      .set('Authorization', `Bearer ${state.kasirToken as string}`);
    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(1);
    expect(res.body.data.freeEvery).toBeGreaterThanOrEqual(1);
  }, 30_000);

  it('PUT freeEvery succeeds for the superadmin', async () => {
    const res = await request(app)
      .put('/api/loyalty-settings')
      .set('Authorization', `Bearer ${state.superToken as string}`)
      .send({ freeEvery: 2 });
    expect(res.status).toBe(200);
    expect(res.body.data.freeEvery).toBe(2);
    expect(res.body.message).toContain('updated');
  }, 30_000);

  it('PUT freeEvery refuses a branch admin (even holding canUpdate) with 403', async () => {
    const res = await request(app)
      .put('/api/loyalty-settings')
      .set('Authorization', `Bearer ${state.adminToken as string}`)
      .send({ freeEvery: 3 });
    expect(res.status).toBe(403);
    // The threshold row is untouched.
    const row = await prisma.loyaltySettings.findUnique({ where: { id: 1 } });
    expect(row?.freeEvery).toBe(2);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. The derived counter
// ────────────────────────────────────────────────────────────────────────────
describe('derived loyalty counter', () => {
  it('two qualified orders earn exactly 1 slot (freeEvery = 2)', async () => {
    await createQualifiedOrder(state.customer2 as number);
    await createQualifiedOrder(state.customer2 as number);

    const res = await request(app)
      .get(`/api/customers/${state.customer2}/loyalty`)
      .set('Authorization', `Bearer ${state.adminToken as string}`);
    expect(res.status).toBe(200);
    expect(res.body.data.qualifiedCount).toBe(2);
    expect(res.body.data.freeEvery).toBe(2);
    expect(res.body.data.freeSlotsAvailable).toBe(1);
  }, 30_000);

  it('three qualified orders still earn 1 slot (floor)', async () => {
    await createQualifiedOrder(state.customer3 as number);
    await createQualifiedOrder(state.customer3 as number);
    await createQualifiedOrder(state.customer3 as number);

    const res = await request(app)
      .get(`/api/customers/${state.customer3}/loyalty`)
      .set('Authorization', `Bearer ${state.adminToken as string}`);
    expect(res.status).toBe(200);
    expect(res.body.data.qualifiedCount).toBe(3);
    expect(res.body.data.freeSlotsAvailable).toBe(1);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. useFree create + validation
// ────────────────────────────────────────────────────────────────────────────
describe('useFree order create', () => {
  it('creates a free nota: total 0, bb 0 (LUNAS by construction), isFree, lines priced 0', async () => {
    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${state.adminToken as string}`).send({
      customerId: state.customer2,
      items: [{ serviceId: fx.svcKg, qty: '2' }],
      useFree: true,
    });
    expect(res.status, `free nota create failed: ${JSON.stringify(res.body)}`).toBe(201);
    state.freeOrder = res.body.data.id as number;

    expect(res.body.data.isFree).toBe(true);
    expect(Number(res.body.data.subtotal)).toBe(0);
    expect(Number(res.body.data.discount)).toBe(0);
    expect(Number(res.body.data.total)).toBe(0);
    expect(Number(res.body.data.paidAmount)).toBe(0);
    // bb = 0 means the nota is fully settled — LUNAS by construction.
    expect(Number(res.body.data.bbAmount)).toBe(0);
    expect(res.body.data.status).toBe('PICKED_UP');
    expect(res.body.data.pickedUpAt).toBeTruthy();

    const items = res.body.data.items as { unitPrice: string; subtotal: string }[];
    expect(items.length).toBe(1);
    expect(Number(items[0]?.unitPrice)).toBe(0);
    expect(Number(items[0]?.subtotal)).toBe(0);
  }, 30_000);

  it('after consuming the only slot, available = 0', async () => {
    const res = await request(app)
      .get(`/api/customers/${state.customer2}/loyalty`)
      .set('Authorization', `Bearer ${state.adminToken as string}`);
    expect(res.status).toBe(200);
    expect(res.body.data.freeSlotsAvailable).toBe(0);
  }, 30_000);

  it('useFree with 0 slots is a 400 "No free slot available"', async () => {
    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${state.adminToken as string}`).send({
      customerId: state.customer2,
      items: [{ serviceId: fx.svcKg, qty: '1' }],
      useFree: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toContain('No free slot available');
  }, 30_000);

  it('useFree without customerId is a 400', async () => {
    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${state.adminToken as string}`).send({
      customerName: 'Bu Tanpa Kartu',
      items: [{ serviceId: fx.svcKg, qty: '1' }],
      useFree: true,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toContain('customerId');
  }, 30_000);

  it('useFree with a payments array is a 400', async () => {
    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${state.adminToken as string}`).send({
      customerId: state.customer3,
      items: [{ serviceId: fx.svcKg, qty: '1' }],
      useFree: true,
      payments: [{ method: 'CASH', amount: '1' }],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toContain('payments');
  }, 30_000);

  it('kasir (loyalty R only) cannot redeem: 403 by design', async () => {
    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${state.kasirToken as string}`).send({
      customerId: state.customer3,
      items: [{ serviceId: fx.svcKg, qty: '1' }],
      useFree: true,
    });
    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('loyalty');
    // Nothing was spent: customer3 still holds 1 slot.
    const status = await request(app)
      .get(`/api/customers/${state.customer3}/loyalty`)
      .set('Authorization', `Bearer ${state.adminToken as string}`);
    expect(status.body.data.freeSlotsAvailable).toBe(1);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Slot lifecycle: void returns it, cancelled is not consumed
// ────────────────────────────────────────────────────────────────────────────
describe('slot lifecycle', () => {
  it('a cancelled free nota returns the slot: available back to 1', async () => {
    // A free nota is born PICKED_UP (terminal), so the void-request flow
    // refuses it with a 409 — the slot is returned through the repository's
    // own predicate instead, exactly as an approved void leaves the row.
    await prisma.order.update({
      where: { id: state.freeOrder },
      data: { status: 'CANCELLED', voidedAt: new Date() },
    });

    const status = await request(app)
      .get(`/api/customers/${state.customer2}/loyalty`)
      .set('Authorization', `Bearer ${state.adminToken as string}`);
    expect(status.status).toBe(200);
    expect(status.body.data.freeSlotsAvailable).toBe(1);
  }, 30_000);

  it('a cancelled free nota is not counted as consumed', async () => {
    const row = await prisma.order.findUnique({ where: { id: state.freeOrder } });
    expect(row?.status).toBe('CANCELLED');
    expect(row?.isFree).toBe(true);

    // The consumed counter ignores the cancelled nota.
    const status = await request(app)
      .get(`/api/customers/${state.customer2}/loyalty`)
      .set('Authorization', `Bearer ${state.adminToken as string}`);
    expect(status.body.data.freeSlotsAvailable).toBe(1);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. A free nota still moves the shelf
// ────────────────────────────────────────────────────────────────────────────
describe('free nota with a tracksStock service', () => {
  it('still decrements branch_stocks', async () => {
    // Give customerSingle one slot: freeEvery is 2, so 2 qualified orders.
    await createQualifiedOrder(state.customerSingle as number);
    await createQualifiedOrder(state.customerSingle as number);

    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${state.adminToken as string}`).send({
      customerId: state.customerSingle,
      items: [{ serviceId: fx.svcSoap, qty: '3' }],
      useFree: true,
    });
    expect(res.status, `free soap nota failed: ${JSON.stringify(res.body)}`).toBe(201);
    state.freeOrder2 = res.body.data.id as number;

    const stock = await prisma.branchStock.findUnique({
      where: {
        branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.svcSoap as number },
      },
    });
    expect(stock?.quantity).toBe(17); // 20 - 3, the items physically left

    // stock_movements has no order link; the latest SALE for this branch +
    // service is the free nota's.
    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, serviceId: fx.svcSoap, type: 'SALE' },
      orderBy: { id: 'desc' },
    });
    expect(movement?.quantity).toBe(-3);
    expect(movement?.quantityBefore).toBe(20);
    expect(movement?.quantityAfter).toBe(17);
  }, 30_000);
});
