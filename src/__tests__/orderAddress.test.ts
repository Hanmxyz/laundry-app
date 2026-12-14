/**
 * Customer address snapshot on orders.
 *
 * WHY THIS SUITE EXISTS
 *
 * The nota the Android client prints carries the delivery/pickup address, so the
 * address must be reachable from the ORDER, not only from the customer master:
 *
 *   * a WALK-IN has `customer_id = NULL` and therefore no customer row to join,
 *     yet the cashier still writes down an address at the counter;
 *   * the address on a nota is a SNAPSHOT — what was used at the time — so a
 *     later edit to the customer master never rewrites history.
 *
 * The assertions that matter:
 *
 *   * a walk-in address is persisted on the order row and returned by both the
 *     create response and the detail read;
 *   * a registered customer's address is copied onto the order when the client
 *     omits `customerAddress`;
 *   * an explicit `customerAddress` overrides the registered customer's address;
 *   * an address longer than 500 characters is a 400 VALIDATION_ERROR naming
 *     `customerAddress`;
 *   * no customer address and no payload address -> `customerAddress` is null,
 *     never an empty string;
 *   * an empty/whitespace-only address -> null.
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
const PASSWORD = 'OrderAddr!Passw0rd';

const email = (label: string) => `oa.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  user: number;
  template: number;
  service: number;
  customer: number;
}

const fx: Partial<Fixtures> = {};

const CUSTOMER_ADDRESS = 'Jl. Melati 12, Paiton';

let token = '';

async function createOrder(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-OA-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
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
    data: { code: `BR-OA-${RUNU}`, name: `Order Address Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Order Address Kasir',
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
        code: `OA-KG-${RUNU}`,
        name: `Order Address Cuci ${RUN}`,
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
        code: `OA-CUST-${RUNU}`,
        name: `Order Address Customer ${RUN}`,
        phone: '081298765433',
        address: CUSTOMER_ADDRESS,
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

describe('order customer address snapshot', () => {
  it('persists a walk-in address and returns it from create and detail', async () => {
    const res = await createOrder({
      customerName: 'Walk In Address',
      customerAddress: CUSTOMER_ADDRESS,
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerId).toBeNull();
    expect(res.body.data.customerAddress).toBe(CUSTOMER_ADDRESS);

    const orderId = res.body.data.id as number;

    // The snapshot really is on the order row, not merely echoed back.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { customerAddress: true },
    });
    expect(row.customerAddress).toBe(CUSTOMER_ADDRESS);

    const detail = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.data.customerAddress).toBe(CUSTOMER_ADDRESS);
  }, 30_000);

  it("copies a registered customer's address onto the order when the client omits it", async () => {
    const res = await createOrder({
      customerId: fx.customer,
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerId).toBe(fx.customer);
    expect(res.body.data.customerAddress).toBe(CUSTOMER_ADDRESS);

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: res.body.data.id as number },
      select: { customerAddress: true },
    });
    expect(row.customerAddress).toBe(CUSTOMER_ADDRESS);
  }, 30_000);

  it("lets an explicit customerAddress override the registered customer's address", async () => {
    const override = 'Jl. Kenanga 7, Kraksaan';

    const res = await createOrder({
      customerId: fx.customer,
      customerAddress: override,
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerId).toBe(fx.customer);
    expect(res.body.data.customerAddress).toBe(override);

    const detail = await request(app)
      .get(`/api/orders/${res.body.data.id as number}`)
      .set('Authorization', `Bearer ${token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.data.customerAddress).toBe(override);
  }, 30_000);

  it('refuses an address longer than 500 characters with a 400 on customerAddress', async () => {
    const res = await createOrder({
      customerName: 'Long Address',
      customerAddress: 'J'.repeat(501),
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/customerAddress/);
  }, 30_000);

  it('leaves customerAddress null when neither a customer nor an address is supplied', async () => {
    const res = await createOrder({
      customerName: 'No Address Walk In',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerAddress).toBeNull();
  }, 30_000);

  it('stores an empty or whitespace-only address as null, never an empty string', async () => {
    const res = await createOrder({
      customerName: 'Blank Address Walk In',
      customerAddress: '   ',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerAddress).toBeNull();

    const row = await prisma.order.findUniqueOrThrow({
      where: { id: res.body.data.id as number },
      select: { customerAddress: true },
    });
    expect(row.customerAddress).toBeNull();
  }, 30_000);

  // The Android app reprints a nota from this route, so the address has to be on
  // the RECEIPT payload as well — create and detail alone do not prove a reprint
  // still prints it. A walk-in receipt carries `customer: null` by design (there
  // is no customer row to freeze), so the snapshot path is exercised with a
  // registered customer whose address was overridden at the counter: the receipt
  // must show what was TYPED, not the master row, and the order header must
  // carry the same frozen value.
  it('returns the address snapshot on the receipt payload a reprint reads', async () => {
    const override = 'Jl. Anggrek 3, Gending';

    const created = await createOrder({
      customerId: fx.customer,
      customerAddress: override,
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(created.status).toBe(201);

    const receipt = await request(app)
      .get(`/api/orders/${created.body.data.id as number}/receipt`)
      .set('Authorization', `Bearer ${token}`);

    expect(receipt.status).toBe(200);
    // Both places on the print payload that can carry it.
    expect(receipt.body.data.customer.address).toBe(override);
    expect(receipt.body.data.order.customerAddress).toBe(override);
  }, 30_000);

  it('puts the address on the preview payload and writes no order', async () => {
    const before = await prisma.order.count({ where: { branchId: fx.branch } });

    // (a) the body omits customerAddress, so the master row supplies it: the
    // price the till quotes must match the nota the create would write.
    const fromMaster = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${token}`)
      .send({ customerId: fx.customer, items: [{ serviceId: fx.service, qty: '1' }] });

    expect(fromMaster.status).toBe(200);
    expect(fromMaster.body.data.customer.address).toBe(CUSTOMER_ADDRESS);

    // (b) a walk-in address typed at the counter reaches the cart as typed.
    const walkIn = await request(app)
      .post('/api/orders/preview')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerName: 'Walk In Preview',
        customerAddress: CUSTOMER_ADDRESS,
        items: [{ serviceId: fx.service, qty: '1' }],
      });

    expect(walkIn.status).toBe(200);
    expect(walkIn.body.data.customer.address).toBe(CUSTOMER_ADDRESS);

    // Preview is READ-ONLY: quoting a cart must never leave a nota behind.
    const after = await prisma.order.count({ where: { branchId: fx.branch } });
    expect(after).toBe(before);
  }, 30_000);
});
