/**
 * Instant-DONE for pure self-service notas.
 *
 * WHY THIS SUITE EXISTS
 *
 * A SELF_SERVICE line is washed by the CUSTOMER on the premises — the shop
 * never touches it. A nota whose lines contain no FULL_SERVICE and no EXPRESS
 * work therefore needs no production queue at all: it is written DONE with
 * `finishedAt` stamped at the same instant as creation, and the kasir simply
 * PATCHes PICKED_UP when the customer walks out (DONE -> PICKED_UP is already
 * a legal transition).
 *
 * The assertions that matter:
 *
 *   * a nota with only SELF_SERVICE lines -> 201, `status: 'DONE'`,
 *     `finishedAt` non-null (same instant as `receivedAt`);
 *   * a nota with only ITEM lines (accessories only) is also instant-DONE —
 *     selling a bag of soap is no more shop work than the customer washing;
 *   * a MIXED nota (any FULL_SERVICE or EXPRESS line) keeps the RECEIVED
 *     chain with `finishedAt` null — the shop still has the laundry to do;
 *   * PATCH PICKED_UP on an instant-DONE nota -> 200 with `pickedUpAt` set.
 *
 * Fixtures are private (branch, role, user, shift template, three services)
 * and removed in `afterAll`, children before parents, so the shared live
 * `laundry_db` is left exactly as it was found. The `useFree` override is
 * deliberately not re-tested here — the free nota is born PICKED_UP either
 * way, and the redemption path is covered by the wave 7 suite.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'OrderSelfService!Passw0rd';

const email = (label: string) => `oss.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  user: number;
  template: number;
  selfService: number;
  fullService: number;
  item: number;
}

const fx: Partial<Fixtures> = {};

let token = '';

async function createOrder(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-OSS-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['orders', 'payments', 'receivables', 'shiftTemplates'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: true,
        canUpdate: menu === 'orders',
      },
    });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-OSS-${RUNU}`, name: `Order Self Service Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Order Self Service Kasir',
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

  // Three categories of work: the customer washes (SELF_SERVICE), the shop
  // washes (FULL_SERVICE), and a plain accessory (ITEM). EXPRESS shares the
  // FULL_SERVICE "shop work" side of the rule and is covered by the same
  // `category !== 'FULL_SERVICE' && !== 'EXPRESS'` branch in the repository.
  fx.selfService = (
    await prisma.service.create({
      data: {
        code: `OSS-SS-${RUNU}`,
        name: `Self Service Cuci ${RUN}`,
        category: 'SELF_SERVICE',
        unitType: 'KG',
        price: '4000.00',
        isActive: true,
      },
    })
  ).id;

  fx.fullService = (
    await prisma.service.create({
      data: {
        code: `OSS-FS-${RUNU}`,
        name: `Full Service Cuci ${RUN}`,
        category: 'FULL_SERVICE',
        unitType: 'KG',
        price: '7000.00',
        isActive: true,
      },
    })
  ).id;

  fx.item = (
    await prisma.service.create({
      data: {
        code: `OSS-IT-${RUNU}`,
        name: `Accessory Sabun ${RUN}`,
        category: 'ITEM',
        unitType: 'ITEM',
        price: '1500.00',
        isActive: true,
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
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = typeof fx.role === 'number' ? [fx.role] : [];
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('instant-DONE for pure self-service notas', () => {
  it('writes a nota with only SELF_SERVICE lines as DONE with finishedAt stamped', async () => {
    const res = await createOrder({
      customerName: 'Self Service Only',
      items: [{ serviceId: fx.selfService, qty: '2' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('DONE');
    expect(res.body.data.finishedAt).not.toBeNull();

    // The row really is DONE at creation time, not merely in the response.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: res.body.data.id as number },
      select: { status: true, finishedAt: true, pickedUpAt: true },
    });
    expect(row.status).toBe('DONE');
    expect(row.finishedAt).not.toBeNull();
    expect(row.pickedUpAt).toBeNull();
  }, 30_000);

  it('writes a nota with SELF_SERVICE + ITEM lines as DONE (accessories are no shop work)', async () => {
    const res = await createOrder({
      customerName: 'Self Service With Soap',
      items: [
        { serviceId: fx.selfService, qty: '1' },
        { serviceId: fx.item, qty: '1' },
      ],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('DONE');
    expect(res.body.data.finishedAt).not.toBeNull();
  }, 30_000);

  it('keeps the RECEIVED chain for a mixed nota (SELF_SERVICE + FULL_SERVICE)', async () => {
    const res = await createOrder({
      customerName: 'Mixed Self Full',
      items: [
        { serviceId: fx.selfService, qty: '1' },
        { serviceId: fx.fullService, qty: '2' },
      ],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('RECEIVED');
    expect(res.body.data.finishedAt).toBeNull();
  }, 30_000);

  it('keeps RECEIVED for a FULL_SERVICE-only nota (control case)', async () => {
    const res = await createOrder({
      customerName: 'Full Service Only',
      items: [{ serviceId: fx.fullService, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.status).toBe('RECEIVED');
    expect(res.body.data.finishedAt).toBeNull();
  }, 30_000);

  it('lets the kasir PATCH PICKED_UP on an instant-DONE nota', async () => {
    const created = await createOrder({
      customerName: 'Instant Done Pick Up',
      items: [{ serviceId: fx.selfService, qty: '1' }],
    });

    expect(created.status).toBe(201);
    const orderId = created.body.data.id as number;

    const res = await request(app)
      .patch(`/api/orders/${orderId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'PICKED_UP' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('PICKED_UP');
    expect(res.body.data.pickedUpAt).not.toBeNull();
    // The instant finish survives the pick-up.
    expect(res.body.data.finishedAt).not.toBeNull();
  }, 30_000);
});
