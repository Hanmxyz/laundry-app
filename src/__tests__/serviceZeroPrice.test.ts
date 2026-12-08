/**
 * A service priced at ZERO is a legitimate catalogue line.
 *
 * The old rule refused `price <= 0` ("a free service is a bug"), which made it
 * impossible to register a complimentary line or an item bundled into a
 * package. The rule is now `price >= 0`: only a NEGATIVE price is a bug.
 *
 * What this suite locks:
 *
 *   * POST /api/services with `price: 0` and with `price: "0"` is a 201 and
 *     the row really stores 0;
 *   * POST with a negative price is a 400 that names the price, and no row is
 *     left behind;
 *   * PUT /:id may drop an existing price to 0, and that change is recorded in
 *     price_histories like any other move;
 *   * a branch price override of 0 is accepted (same concept, same rule);
 *   * a 0-priced service can be SOLD: the nota line, the nota subtotal and the
 *     nota total are all 0 and nothing is owed, i.e. the downstream money maths
 *     already handles a free line.
 *
 * Fixtures are private (branch, role, user, template, services) and removed in
 * `afterAll` children before parents, so the shared live `laundry_db` is left
 * exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'SvcZeroPrice!Passw0rd';

const email = (label: string) => `szp.${label}.${RUN}@test.local`;
const code = (label: string) => `SZP-${label}-${RUNU}`;

interface Fixtures {
  branch: number;
  role: number;
  user: number;
  template: number;
  /** A normally priced service, used to prove a PUT can drop it to 0. */
  paid: number;
}

const fx: Partial<Fixtures> = {};

let token = '';

/** Minimal valid catalogue body; every case overrides `code` and `price`. */
const serviceBody = (label: string, price: unknown, extra: Record<string, unknown> = {}) => ({
  code: code(label),
  name: `Zero Price ${label} ${RUN}`,
  unitType: 'KG',
  category: 'FULL_SERVICE',
  price,
  ...extra,
});

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-SZP-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['services', 'orders', 'payments', 'shiftTemplates', 'branchPrices'] as const) {
    await prisma.roleMenuGrant.create({
      data: { roleId: role.id, menu, canRead: true, canCreate: true, canUpdate: true },
    });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-SZP-${RUNU}`, name: `Zero Price Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Zero Price Kasir',
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  // One all-day ACTIVE template, so the sell case resolves a shift whatever
  // the wall clock says.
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

  // Branch-owned, so the BRANCH caller below is allowed to edit it — a global
  // catalogue row is 403 for a branch admin (ownership rule).
  fx.paid = (
    await prisma.service.create({
      data: {
        code: code('PAID'),
        name: `Paid Line ${RUN}`,
        category: 'FULL_SERVICE',
        unitType: 'KG',
        price: '7000.00',
        isActive: true,
        branchId: branch.id,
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
  await prisma.paymentAllocation.deleteMany({
    where: { payment: { branchId: { in: branchIds } } },
  });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchServicePrice.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.priceHistory.deleteMany({ where: { service: { code: { contains: RUNU } } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = typeof fx.role === 'number' ? [fx.role] : [];
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('POST /api/services with a zero price', () => {
  it('accepts price 0 (number) and stores 0', async () => {
    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(serviceBody('ZERO-NUM', 0));

    expect(res.status).toBe(201);
    expect(Number(res.body.data.service.price)).toBe(0);

    const row = await prisma.service.findUniqueOrThrow({
      where: { id: res.body.data.service.id as number },
      select: { price: true },
    });
    expect(Number(row.price)).toBe(0);
  }, 30_000);

  it('accepts price "0" (string) via coercion', async () => {
    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(serviceBody('ZERO-STR', '0'));

    expect(res.status).toBe(201);
    expect(Number(res.body.data.service.price)).toBe(0);
  }, 30_000);

  it('still refuses a negative price and writes no row', async () => {
    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(serviceBody('NEG', -1));

    expect(res.status).toBe(400);
    expect(String(res.body.error?.message ?? '')).toMatch(/negative/i);

    const leftover = await prisma.service.count({ where: { code: code('NEG') } });
    expect(leftover).toBe(0);
  }, 30_000);
});

describe('PUT /api/services/:id with a zero price', () => {
  it('lets an existing price drop to 0 and records the change in price_histories', async () => {
    const res = await request(app)
      .put(`/api/services/${fx.paid}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ price: 0 });

    expect(res.status).toBe(200);
    expect(Number(res.body.data.price)).toBe(0);

    const history = await prisma.priceHistory.findFirstOrThrow({
      where: { serviceId: fx.paid as number, branchId: null },
      orderBy: { id: 'desc' },
    });
    expect(Number(history.oldPrice)).toBe(7000);
    expect(Number(history.newPrice)).toBe(0);
  }, 30_000);
});

describe('branch price override of 0', () => {
  it('accepts a 0 override for a service in the caller branch', async () => {
    const res = await request(app)
      .put('/api/services/prices')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branch))
      .send({ serviceId: fx.paid, price: 0 });

    expect([200, 201], JSON.stringify(res.body)).toContain(res.status);
    expect(Number(res.body.data?.price ?? 0)).toBe(0);
  }, 30_000);
});

describe('selling a zero-priced service', () => {
  it('writes a nota whose line, subtotal and total are 0 and owes nothing', async () => {
    const free = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(serviceBody('SELL', 0));
    expect(free.status).toBe(201);
    const freeId = free.body.data.service.id as number;

    const res = await request(app)
      .post('/api/orders')
      .set('Authorization', `Bearer ${token}`)
      .send({
        customerName: 'Free Line Customer',
        items: [{ serviceId: freeId, qty: '1' }],
      });

    expect(res.status).toBe(201);
    expect(Number(res.body.data.total)).toBe(0);
    expect(Number(res.body.data.subtotal)).toBe(0);
    expect(Number(res.body.data.bbAmount)).toBe(0);

    const line = res.body.data.items[0] as { subtotal: string; unitPrice: string };
    expect(Number(line.unitPrice)).toBe(0);
    expect(Number(line.subtotal)).toBe(0);
  }, 30_000);
});
