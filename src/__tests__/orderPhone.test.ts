/**
 * Customer phone snapshot on orders.
 *
 * WHY THIS SUITE EXISTS
 *
 * The Android client opens a WhatsApp chat straight from a transaction, so the
 * number must be reachable from the ORDER, not only from the customer master:
 *
 *   * a WALK-IN has `customer_id = NULL` and therefore no customer row to join,
 *     yet the cashier still records a number at the counter;
 *   * the number on a nota is a SNAPSHOT — what was used at the time — so a
 *     later edit to the customer master never rewrites history.
 *
 * The assertions that matter:
 *
 *   * a walk-in phone arrives normalised (`0812-3456-7890` -> `08123456789`) and
 *     is returned by both the create response and the detail read;
 *   * a registered customer's number is copied onto the order when the client
 *     omits `customerPhone`;
 *   * an explicit `customerPhone` overrides the registered customer's number;
 *   * an implausible number is a 400 VALIDATION_ERROR on `customerPhone`;
 *   * no customer and no phone -> `customerPhone` is null, never an empty string.
 *
 * Fixtures are private (branch, role, user, shift template, service, customer)
 * and removed in `afterAll`, children before parents, so the shared live
 * `laundry_db` is left exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'OrderPhone!Passw0rd';

const email = (label: string) => `op.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  user: number;
  template: number;
  service: number;
  customer: number;
}

const fx: Partial<Fixtures> = {};

const CUSTOMER_PHONE = '081298765432';

let token = '';

async function createOrder(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-OP-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['orders', 'payments', 'receivables', 'shiftTemplates', 'branchStock'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: menu !== 'branchStock',
        canUpdate: menu === 'orders',
      },
    });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-OP-${RUNU}`, name: `Order Phone Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Order Phone Kasir',
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  // One all-day ACTIVE template, so every nota in this suite resolves a shift
  // regardless of the wall clock.
  fx.template = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `Shift All Day ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  fx.service = (
    await prisma.service.create({
      data: {
        code: `OP-KG-${RUNU}`,
        name: `Order Phone Cuci ${RUN}`,
        category: 'SELF_SERVICE',
        unitType: 'KG',
        price: '7000.00',
        isActive: true,
      },
    })
  ).id;

  fx.customer = (
    await prisma.customer.create({
      data: {
        branchId: branch.id,
        code: `OP-CUST-${RUNU}`,
        name: `Order Phone Customer ${RUN}`,
        phone: CUSTOMER_PHONE,
      },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('kasir'), password: PASSWORD });

  expect(login.status).toBe(200);
  token = login.body.data.token as string;
}, 60_000);

afterAll(async () => {
  const branchIds = typeof fx.branch === 'number' ? [fx.branch] : [];

  // Children before parents — every FK here is ON DELETE RESTRICT.
  await prisma.coinMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.customer.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = typeof fx.role === 'number' ? [fx.role] : [];
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('order customer phone snapshot', () => {
  it('normalises a walk-in number and returns it from create and detail', async () => {
    const res = await createOrder({
      customerName: 'Walk In Phone',
      customerPhone: '0812-3456-7890',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerId).toBeNull();
    // 0812-3456-7890 is 12 digits once the dashes go, so the canonical form is
    // 081234567890 — the point is that the separator form is normalised, not
    // that the number is truncated.
    expect(res.body.data.customerPhone).toBe('081234567890');

    const orderId = res.body.data.id as number;

    const detail = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.data.customerPhone).toBe('081234567890');
  }, 30_000);

  it("copies a registered customer's phone onto the order when the client omits it", async () => {
    const res = await createOrder({
      customerId: fx.customer,
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerId).toBe(fx.customer);
    expect(res.body.data.customerPhone).toBe(CUSTOMER_PHONE);

    // The snapshot really is on the order row, not merely joined on read.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: res.body.data.id as number },
      select: { customerPhone: true },
    });
    expect(row.customerPhone).toBe(CUSTOMER_PHONE);
  }, 30_000);

  it("lets an explicit customerPhone override the registered customer's phone", async () => {
    const res = await createOrder({
      customerId: fx.customer,
      customerPhone: '+62 812 0000 1111',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerId).toBe(fx.customer);
    expect(res.body.data.customerPhone).toBe('081200001111');

    const detail = await request(app)
      .get(`/api/orders/${res.body.data.id as number}`)
      .set('Authorization', `Bearer ${token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.data.customerPhone).toBe('081200001111');
  }, 30_000);

  it('refuses an implausible phone with a 400 on customerPhone', async () => {
    const res = await createOrder({
      customerName: 'Bad Phone',
      customerPhone: '12345',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/customerPhone/);
  }, 30_000);

  it('leaves customerPhone null when neither a customer nor a phone is supplied', async () => {
    const res = await createOrder({
      customerName: 'No Phone Walk In',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerPhone).toBeNull();
  }, 30_000);
});
