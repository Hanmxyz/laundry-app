/**
 * Service ARCHIVED (soft delete) — the terminal state of the catalogue.
 *
 * WHY THIS SUITE EXISTS
 *
 * The catalogue has three states and only two columns:
 *
 *   ACTIVE    is_active 1, archived_at NULL  -> sellable
 *   INACTIVE  is_active 0, archived_at NULL  -> retired, reversible via PATCH /:id/status
 *   ARCHIVED  archived_at NOT NULL           -> deleted: never sellable again
 *
 * DELETE /api/services/:id sets `archived_at` instead of removing the row,
 * because six foreign keys point at `services` (order_items,
 * branch_service_prices, price_histories, stock_movements, branch_stocks,
 * expense_items), all ON DELETE RESTRICT: a physical delete fails with MySQL
 * 1451, and dropping the constraints would orphan every historical nota line.
 *
 * The assertions below pin the whole contract:
 *   * archiving returns the row plus its usage counts, and the row survives;
 *   * an archived row is absent from every list and from the POS price picker,
 *     even when `includeInactive` is set — archived is not "retired";
 *   * it cannot be sold, edited, resurrected or archived twice;
 *   * a role without `services.canDelete` is refused;
 *   * a stock-tracked service that still holds goods cannot be archived.
 *
 * Fixtures are private (branch, roles, users, template, services) and removed in
 * `afterAll`, children before parents, so the shared live `laundry_db` is left
 * exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'SvcArchive!Passw0rd';

const email = (label: string) => `sa.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  /** Role with `services` read/create/update but NOT canDelete — proves the 403. */
  noDeleteRole: number;
  user: number;
  noDeleteUser: number;
  template: number;
  /** KG service that gets nota history before it is archived. */
  service: number;
  /** Untouched live service, so the 403 cannot come from "already archived". */
  liveService: number;
  /** Stock-tracked ITEM service used for the stock guard. */
  stockService: number;
}

const fx: Partial<Fixtures> = {};

let token = '';
let noDeleteToken = '';

async function createOrder(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

/** A paid nota that names the service, so `order_items` references it. */
async function sellOnce(serviceId: number): Promise<number> {
  const res = await createOrder({
    // Every nota carries a name, and this suite does not need a customer row:
    // a walk-in is enough to put a line in `order_items`.
    customerName: `Arsip Walk-in ${RUN}`,
    items: [{ serviceId, qty: '1' }],
    payments: [{ method: 'CASH', amount: '7000' }],
  });
  expect(res.status).toBe(201);
  return res.body.data.id as number;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-SA-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of [
    'services',
    'branchPrices',
    'orders',
    'payments',
    'shiftTemplates',
    'branchStock',
  ] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: menu !== 'branchStock',
        canUpdate: menu === 'services' || menu === 'branchStock',
        // services.canDelete gates the ARCHIVE route. Without it the whole
        // feature would answer 403 and this suite would "pass" by never
        // exercising the archive at all.
        canDelete: menu === 'services',
      },
    });
  }

  const noDeleteRole = await prisma.role.create({
    data: { name: `ROLE-SA-NODEL-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.noDeleteRole = noDeleteRole.id;
  await prisma.roleMenuGrant.create({
    data: {
      roleId: noDeleteRole.id,
      menu: 'services',
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: false,
    },
  });

  const branch = await prisma.branch.create({
    data: { code: `BR-SA-${RUNU}`, name: `Service Archive Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Service Archive Admin',
        email: email('admin'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  fx.noDeleteUser = (
    await prisma.user.create({
      data: {
        name: 'Service Archive Viewer',
        email: email('nodelete'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: noDeleteRole.id,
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

  // Branch-owned rows: a BRANCH-scoped caller may only archive its OWN rows.
  fx.service = (
    await prisma.service.create({
      data: {
        code: `SA-KG-${RUNU}`,
        name: `Cuci Arsip ${RUN}`,
        category: 'FULL_SERVICE',
        unitType: 'KG',
        price: '7000.00',
        branchId: branch.id,
        isActive: true,
      },
    })
  ).id;

  fx.liveService = (
    await prisma.service.create({
      data: {
        code: `SA-LIVE-${RUNU}`,
        name: `Cuci Hidup ${RUN}`,
        category: 'FULL_SERVICE',
        unitType: 'KG',
        price: '6000.00',
        branchId: branch.id,
        isActive: true,
      },
    })
  ).id;

  fx.stockService = (
    await prisma.service.create({
      data: {
        code: `SA-STK-${RUNU}`,
        name: `Sabun Arsip ${RUN}`,
        category: 'ITEM',
        unitType: 'ITEM',
        price: '5000.00',
        branchId: branch.id,
        isActive: true,
        tracksStock: true,
        minStock: 2,
      },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('admin'), password: PASSWORD });
  expect(login.status).toBe(200);
  token = login.body.data.token as string;

  const noDeleteLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: email('nodelete'), password: PASSWORD });
  expect(noDeleteLogin.status).toBe(200);
  noDeleteToken = noDeleteLogin.body.data.token as string;
}, 60_000);

afterAll(async () => {
  const branchIds = typeof fx.branch === 'number' ? [fx.branch] : [];
  const serviceIds = [fx.service, fx.liveService, fx.stockService].filter(
    (id): id is number => typeof id === 'number'
  );

  // Children before parents — every FK here is ON DELETE RESTRICT.
  await prisma.coinMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchServicePrice.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.priceHistory.deleteMany({ where: { serviceId: { in: serviceIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });

  // Archived rows have no remaining references, so they can be removed here.
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role, fx.noDeleteRole].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('service archive (soft delete)', () => {
  it('archives a service that has nota history and reports its usage counts', async () => {
    // A real nota first: the whole point of a soft delete is that this line
    // survives while the service stops being sellable.
    await sellOnce(fx.service as number);

    const res = await request(app)
      .delete(`/api/services/${fx.service}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.service.status).toBe('ARCHIVED');
    expect(res.body.data.service.archivedAt).not.toBeNull();
    expect(res.body.data.service.archivedBy).toBe(fx.user);
    expect(res.body.data.usage.notaLines).toBeGreaterThan(0);
    // `isActive` is flipped too, so a reader that predates `archived_at` — one
    // that only knows the retirement flag — refuses the row as well.
    expect(res.body.data.service.isActive).toBe(false);

    // The row is STILL in the database — nothing was destroyed.
    const row = await prisma.service.findUniqueOrThrow({
      where: { id: fx.service as number },
      select: { archivedAt: true, archivedBy: true },
    });
    expect(row.archivedAt).not.toBeNull();
    expect(row.archivedBy).toBe(fx.user);

    // And the nota line still resolves to it.
    const line = await prisma.orderItem.findFirstOrThrow({
      where: { serviceId: fx.service as number },
      select: { name: true },
    });
    expect(line.name).toBe(`Cuci Arsip ${RUN}`);
  }, 30_000);

  it('hides the archived service from every list except includeArchived', async () => {
    const code = `SA-KG-${RUNU}`;

    const byDefault = await request(app)
      .get(`/api/services?code=${code}&limit=100`)
      .set('Authorization', `Bearer ${token}`);
    expect(byDefault.status).toBe(200);
    expect(byDefault.body.data).toHaveLength(0);

    // `includeInactive` is NOT a way to see deleted rows: archived != retired.
    const withInactive = await request(app)
      .get(`/api/services?code=${code}&includeInactive=true&limit=100`)
      .set('Authorization', `Bearer ${token}`);
    expect(withInactive.status).toBe(200);
    expect(withInactive.body.data).toHaveLength(0);

    // The audit/trash flag is the only way in.
    const withArchived = await request(app)
      .get(`/api/services?code=${code}&includeArchived=true&limit=100`)
      .set('Authorization', `Bearer ${token}`);
    expect(withArchived.status).toBe(200);
    expect(withArchived.body.data).toHaveLength(1);
    expect(withArchived.body.data[0].status).toBe('ARCHIVED');
    expect(withArchived.body.data[0].id).toBe(fx.service);
  }, 30_000);

  it('drops the archived service from the resolved POS price list', async () => {
    const res = await request(app)
      .get('/api/services/prices/resolved')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branch));

    expect(res.status).toBe(200);
    const ids = (res.body.data as Array<{ serviceId: number }>).map((row) => row.serviceId);
    expect(ids).not.toContain(fx.service);
    // The live sibling proves the assertion is about the archive, not an empty list.
    expect(ids).toContain(fx.liveService);

    // `includeInactive` must not resurrect it either.
    const withInactive = await request(app)
      .get('/api/services/prices/resolved?includeInactive=true')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branch));
    expect(withInactive.status).toBe(200);
    const inactiveIds = (withInactive.body.data as Array<{ serviceId: number }>).map(
      (row) => row.serviceId
    );
    expect(inactiveIds).not.toContain(fx.service);
  }, 30_000);

  it('refuses to sell an archived service on a new nota', async () => {
    const res = await createOrder({
      customerName: `Arsip Walk-in ${RUN}`,
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [{ method: 'CASH', amount: '7000' }],
    });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/archived/);
  }, 30_000);

  it('refuses to change the status of an archived service', async () => {
    const res = await request(app)
      .patch(`/api/services/${fx.service}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'ACTIVE' });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/archived/);
  }, 30_000);

  it('refuses to edit an archived service', async () => {
    const res = await request(app)
      .put(`/api/services/${fx.service}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: `Renamed ${RUN}` });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/archived/);
  }, 30_000);

  it('refuses to archive the same service twice', async () => {
    const res = await request(app)
      .delete(`/api/services/${fx.service}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/already archived/);
  }, 30_000);

  it('refuses to archive without services.canDelete', async () => {
    const res = await request(app)
      .delete(`/api/services/${fx.liveService}`)
      .set('Authorization', `Bearer ${noDeleteToken}`);

    expect(res.status).toBe(403);

    // The row was not touched by the refused call.
    const row = await prisma.service.findUniqueOrThrow({
      where: { id: fx.liveService as number },
      select: { archivedAt: true },
    });
    expect(row.archivedAt).toBeNull();
  }, 30_000);

  it('refuses to archive a stock-tracked service that still holds stock', async () => {
    await prisma.branchStock.create({
      data: { branchId: fx.branch as number, serviceId: fx.stockService as number, quantity: 5 },
    });

    const blocked = await request(app)
      .delete(`/api/services/${fx.stockService}`)
      .set('Authorization', `Bearer ${token}`);
    expect(blocked.status).toBe(409);
    expect(String(blocked.body.error.message)).toMatch(/stock/);

    // Still live after the refusal.
    const untouched = await prisma.service.findUniqueOrThrow({
      where: { id: fx.stockService as number },
      select: { archivedAt: true },
    });
    expect(untouched.archivedAt).toBeNull();

    // Zero the shelf, then the same call succeeds.
    await prisma.branchStock.updateMany({
      where: { serviceId: fx.stockService as number },
      data: { quantity: 0 },
    });

    const ok = await request(app)
      .delete(`/api/services/${fx.stockService}`)
      .set('Authorization', `Bearer ${token}`);
    expect(ok.status).toBe(200);
    expect(ok.body.data.service.status).toBe('ARCHIVED');
    expect(ok.body.data.usage.stockOnHand).toBe(0);
    expect(ok.body.data.usage.branchStocks).toBe(1);
  }, 30_000);
});
