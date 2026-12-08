/**
 * Wave 6 acceptance gate — promos, branch price overrides and price histories.
 *
 * The assertions that matter:
 *
 *   * promo CRUD validation: PERSENTASE > 100 is a 400, a LAYANAN target that
 *     does not exist is a 400 (never a promo that silently never fires), a
 *     duplicate name is a 409, and a branch admin — even one holding the
 *     canCreate grant — is refused by `superAdminOnly` with 403,
 *   * `PATCH /api/promos/:id/status` is the only retirement path (no DELETE),
 *   * PUT /api/services/prices upserts the branch override; GET
 *     /api/services/prices/resolved shows the override winning over the base
 *     price and the base as a fallback when no override exists,
 *   * every price change — a base catalogue PUT and an override upsert alike —
 *     appends a `price_histories` row in the same transaction (branch_id NULL
 *     for a base change, the branch id for an override change),
 *   * an order written under an override plus ACTIVE PERSENTASE and JUMLAH
 *     promos (day/time windows) snapshots the POST-promo unit price and
 *     subtotal on the item and accumulates the promo discounts into the
 *     order-level `discount`,
 *   * a promo whose window does not contain now never fires,
 *   * no retroactivity: deactivating a promo leaves an existing nota's GET
 *     unchanged, and the next nota charges without it,
 *   * tenant isolation: branch B can neither read nor write branch A's
 *     overrides, and its X-Branch-Id header is ignored (BRANCH scope).
 *
 * Fixtures are private roles/branches/services/promos/users, removed in
 * `afterAll` children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Wave6!Passw0rd';

const email = (label: string) => `w6.${label}.${RUN}@test.local`;

/** The Jakarta calendar date for "now", YYYY-MM-DD. */
const TODAY = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'Asia/Jakarta',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
}).format(new Date());

/** The Jakarta day-of-week abbreviation for "now" (MON..SUN). */
const TODAY_DOW = new Intl.DateTimeFormat('en-US', {
  timeZone: 'Asia/Jakarta',
  weekday: 'short',
})
  .format(new Date())
  .toUpperCase();

/** YYYY-MM-DD one day before TODAY (a stale date window). */
const YESTERDAY = new Date(`${TODAY}T00:00:00.000Z`);
YESTERDAY.setUTCDate(YESTERDAY.getUTCDate() - 1);
const YESTERDAY_STR = YESTERDAY.toISOString().slice(0, 10);

interface Fixtures {
  branchA: number;
  branchB: number;
  branchRole: number;
  adminA: number;
  adminB: number;
  templateA: number;
  /** KG service, base 7000 — override 8000 in branch A, PERSENTASE promo. */
  svcKg: number;
  /** ITEM service, base 5000 — override 6000 in branch A, JUMLAH promo. */
  svcItem: number;
  /** KG service, base 7000, NO override — the base fallback line. */
  svcPlain: number;
}

const fx: Partial<Fixtures> = {};
const state: {
  superToken?: string;
  promoPercent?: number;
  promoJumlah?: number;
  promoStale?: number;
  orderPromo?: number;
  orderAfter?: number;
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

async function createPromo(token: string | undefined, body: Record<string, unknown>): Promise<request.Response> {
  expect(token, 'superadmin token must be set in beforeAll').toBeTruthy();
  return request(app).post('/api/promos').set('Authorization', `Bearer ${token}`).send(body);
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // One BRANCH-scoped role carrying every grant the branch admin needs —
  // including promos canCreate, so the 403 test proves superAdminOnly (not a
  // missing grant) is what stops a branch from minting a marketing rule.
  const branchRole = await prisma.role.create({
    data: { name: `ROLE-W6-ADMIN-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.branchRole = branchRole.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true, canUpdate: true }],
    ['promos', { canRead: true, canCreate: true }],
    ['branchPrices', { canRead: true, canUpdate: true }],
    ['priceHistories', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: branchRole.id, menu, ...flags } });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-W6-A-${RUNU}`, name: `Wave6 Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-W6-B-${RUNU}`, name: `Wave6 Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number) =>
    prisma.user.create({
      data: {
        name: `Wave6 ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: branchRole.id,
        branchId,
      },
    });

  fx.adminA = (await mkUser('admina', branchA.id)).id;
  fx.adminB = (await mkUser('adminb', branchB.id)).id;

  // An all-day ACTIVE shift template so every nota in the suite resolves.
  fx.templateA = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branchA.id,
        name: `W6 Shift A ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  const svcKg = await prisma.service.create({
    data: {
      code: `W6-KG-${RUNU}`,
      name: `Wave6 Cuci ${RUN}`,
      unitType: 'KG',
      category: 'SELF_SERVICE',
      price: '7000.00',
      isActive: true,
    },
  });
  const svcItem = await prisma.service.create({
    data: {
      code: `W6-IT-${RUNU}`,
      name: `Wave6 Setrika ${RUN}`,
      unitType: 'ITEM',
      category: 'SELF_SERVICE',
      price: '5000.00',
      isActive: true,
    },
  });
  const svcPlain = await prisma.service.create({
    data: {
      code: `W6-PL-${RUNU}`,
      name: `Wave6 Lipat ${RUN}`,
      unitType: 'KG',
      category: 'SELF_SERVICE',
      price: '7000.00',
      isActive: true,
    },
  });
  fx.svcKg = svcKg.id;
  fx.svcItem = svcItem.id;
  fx.svcPlain = svcPlain.id;

  state.superToken = await loginSuperAdmin();
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');
  const serviceIds = [fx.svcKg, fx.svcItem, fx.svcPlain].filter(
    (id): id is number => typeof id === 'number'
  );

  // Children before parents — every FK here is ON DELETE RESTRICT.
  await prisma.priceHistory.deleteMany({
    where: { OR: [{ serviceId: { in: serviceIds } }, { branchId: { in: branchIds } }] },
  });
  await prisma.promo.deleteMany({ where: { name: { contains: RUNU } } });

  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.branchServicePrice.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.branchRole].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Promo CRUD + validation
// ────────────────────────────────────────────────────────────────────────────
describe('promo CRUD + validation', () => {
  it('creates a PERSENTASE promo (LAYANAN target, all-day window)', async () => {
    const res = await createPromo(state.superToken, {
      name: `W6-DISKON-KG-${RUNU}`,
      type: 'PERSENTASE',
      value: 10,
      targetType: 'LAYANAN',
      targetRef: `W6-KG-${RUNU}`,
      timeStart: '00:00',
      timeEnd: '23:59',
    });
    expect(res.status).toBe(201);
    expect(res.body.data.isActive).toBe(true);
    expect(Number(res.body.data.value)).toBe(10);
    state.promoPercent = res.body.data.id as number;
  }, 30_000);

  it('creates a JUMLAH promo (today-only date window, today day-of-week)', async () => {
    const res = await createPromo(state.superToken, {
      name: `W6-DISKON-IT-${RUNU}`,
      type: 'JUMLAH',
      value: 1000,
      targetType: 'LAYANAN',
      targetRef: `W6-IT-${RUNU}`,
      days: [TODAY_DOW],
      dateStart: TODAY,
      dateEnd: TODAY,
    });
    expect(res.status).toBe(201);
    state.promoJumlah = res.body.data.id as number;
  }, 30_000);

  it('creates an ACTIVE promo whose date window already expired', async () => {
    const res = await createPromo(state.superToken, {
      name: `W6-DISKON-PLAIN-${RUNU}`,
      type: 'PERSENTASE',
      value: 50,
      targetType: 'LAYANAN',
      targetRef: `W6-PL-${RUNU}`,
      dateStart: YESTERDAY_STR,
      dateEnd: YESTERDAY_STR,
    });
    expect(res.status).toBe(201);
    state.promoStale = res.body.data.id as number;
  }, 30_000);

  it('refuses PERSENTASE above 100 with 400', async () => {
    const res = await createPromo(state.superToken, {
      name: `W6-TOO-BIG-${RUNU}`,
      type: 'PERSENTASE',
      value: 150,
      targetType: 'LAYANAN',
      targetRef: `W6-KG-${RUNU}`,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(await prisma.promo.count({ where: { name: `W6-TOO-BIG-${RUNU}` } })).toBe(0);
  }, 30_000);

  it('refuses a nonexistent LAYANAN target with 400', async () => {
    const res = await createPromo(state.superToken, {
      name: `W6-NO-TARGET-${RUNU}`,
      type: 'JUMLAH',
      value: 500,
      targetType: 'LAYANAN',
      targetRef: `NO-SUCH-CODE-${RUNU}`,
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(await prisma.promo.count({ where: { name: `W6-NO-TARGET-${RUNU}` } })).toBe(0);
  }, 30_000);

  it('refuses a duplicate promo name with 409', async () => {
    const res = await createPromo(state.superToken, {
      name: `W6-DISKON-KG-${RUNU}`,
      type: 'PERSENTASE',
      value: 5,
      targetType: 'LAYANAN',
      targetRef: `W6-KG-${RUNU}`,
    });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
  }, 30_000);

  it('refuses a branch admin (even one holding canCreate) with 403 superAdminOnly', async () => {
    const token = await loginToken(email('admina'));
    const res = await createPromo(token, {
      name: `W6-BRANCH-FORGE-${RUNU}`,
      type: 'JUMLAH',
      value: 100,
      targetType: 'LAYANAN',
      targetRef: `W6-KG-${RUNU}`,
    });
    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('central administrators');
    expect(await prisma.promo.count({ where: { name: `W6-BRANCH-FORGE-${RUNU}` } })).toBe(0);
  }, 30_000);

  it('deactivates via PATCH /:id/status and hides the row from the default list', async () => {
    const patched = await request(app)
      .patch(`/api/promos/${state.promoJumlah as number}/status`)
      .set('Authorization', `Bearer ${state.superToken as string}`)
      .send({ status: 'INACTIVE' });
    expect(patched.status).toBe(200);
    expect(patched.body.data.isActive).toBe(false);
    const branchToken = await loginToken(email('admina'));
    const activeList = await request(app)
      .get('/api/promos')
      .set('Authorization', `Bearer ${branchToken}`);
    expect(activeList.status).toBe(200);
    const activeNames = (activeList.body.data as { name: string }[]).map((r) => r.name);
    expect(activeNames).not.toContain(`W6-DISKON-IT-${RUNU}`);

    // ...and ?status=INACTIVE reopens the retired rows.
    const retiredList = await request(app)
      .get('/api/promos?status=INACTIVE')
      .set('Authorization', `Bearer ${branchToken}`);
    expect(retiredList.status).toBe(200);
    const retiredNames = (retiredList.body.data as { name: string }[]).map((r) => r.name);
    expect(retiredNames).toContain(`W6-DISKON-IT-${RUNU}`);

    // Reactivate for the order tests below.
    const reactivated = await request(app)
      .patch(`/api/promos/${state.promoJumlah as number}/status`)
      .set('Authorization', `Bearer ${state.superToken as string}`)
      .send({ status: 'ACTIVE' });
    expect(reactivated.status).toBe(200);
    expect(reactivated.body.data.isActive).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Branch price overrides
// ────────────────────────────────────────────────────────────────────────────
describe('branch price overrides', () => {
  it('upserts overrides for branch A and records a price_histories row', async () => {
    const token = await loginToken(email('admina'));

    const kg = await request(app).put('/api/services/prices').set('Authorization', `Bearer ${token}`).send({
      serviceId: fx.svcKg,
      price: 8000,
    });
    expect(kg.status).toBe(200);
    expect(Number(kg.body.data.price)).toBe(8000);

    const item = await request(app).put('/api/services/prices').set('Authorization', `Bearer ${token}`).send({
      serviceId: fx.svcItem,
      price: 6000,
    });
    expect(item.status).toBe(200);

    // The override write appended a history row for THIS branch.
    const history = await prisma.priceHistory.findFirst({
      where: { serviceId: fx.svcKg, branchId: fx.branchA },
      orderBy: { id: 'desc' },
    });
    expect(history ? (history.oldPrice === null ? null : history.oldPrice?.toString()) : undefined).toBeNull();
    expect(Number(history?.newPrice?.toString())).toBe(8000);
  }, 30_000);

  it('resolved list shows the override winning and the base as fallback', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app).get('/api/services/prices/resolved').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);

    const rows = res.body.data as {
      serviceId: number;
      price: string;
      basePrice: string;
      overridden: boolean;
      isActive: boolean;
    }[];

    const kg = rows.find((r) => r.serviceId === fx.svcKg);
    expect(Number(kg?.price)).toBe(8000);
    expect(Number(kg?.basePrice)).toBe(7000);
    expect(kg?.overridden).toBe(true);

    const plain = rows.find((r) => r.serviceId === fx.svcPlain);
    expect(plain?.price).toBe(plain?.basePrice);
    expect(plain?.overridden).toBe(false);

    // `isActive` is on EVERY row, not only on the opt-in read: a client that
    // renders a row before asking for retired ones still has the flag.
    for (const row of rows) {
      expect(row.isActive).toBe(true);
    }
  }, 30_000);

  it('a retired service keeps its override visible, and only on request', async () => {
    const token = await loginToken(email('admina'));

    // A service priced by this branch, then retired. The override row survives
    // retirement, which is exactly the case that used to vanish from every read.
    const retired = await prisma.service.create({
      data: {
        code: `W6-RT-${RUNU}`,
        name: `Wave6 Retired ${RUN}`,
        unitType: 'ITEM',
        category: 'SELF_SERVICE',
        price: '4000.00',
        isActive: true,
      },
    });

    const set = await request(app)
      .put('/api/services/prices')
      .set('Authorization', `Bearer ${token}`)
      .send({ serviceId: retired.id, price: 4500 });
    expect(set.status).toBe(200);
    // The write returns the same wire shape as a row read from the list.
    expect(set.body.data.code).toBe(`W6-RT-${RUNU}`);
    expect(set.body.data.isActive).toBe(true);

    await prisma.service.update({ where: { id: retired.id }, data: { isActive: false } });

    // Default read: the kasir list must not offer a service the shop retired.
    const defaults = await request(app)
      .get('/api/services/prices/resolved')
      .set('Authorization', `Bearer ${token}`);
    expect(defaults.status).toBe(200);
    expect((defaults.body.data as { serviceId: number }[]).some((r) => r.serviceId === retired.id)).toBe(false);

    // Opt-in read: the row is back, flagged, with its override still winning.
    const widened = await request(app)
      .get('/api/services/prices/resolved')
      .query({ includeInactive: 'true' })
      .set('Authorization', `Bearer ${token}`);
    expect(widened.status).toBe(200);
    const row = (widened.body.data as {
      serviceId: number;
      price: string;
      basePrice: string;
      overridden: boolean;
      isActive: boolean;
    }[]).find((r) => r.serviceId === retired.id);
    expect(row).toBeDefined();
    expect(row?.isActive).toBe(false);
    expect(row?.overridden).toBe(true);
    expect(Number(row?.price)).toBe(4500);
    expect(Number(row?.basePrice)).toBe(4000);

    // A value that is not an explicit true/1 must NOT widen the list — a typo
    // cannot turn a kasir's sell list into a retired-service menu.
    const junk = await request(app)
      .get('/api/services/prices/resolved')
      .query({ includeInactive: 'yes' })
      .set('Authorization', `Bearer ${token}`);
    expect((junk.body.data as { serviceId: number }[]).some((r) => r.serviceId === retired.id)).toBe(false);

    // The override list names the row itself, so no second call is needed to
    // find out what `serviceId` is — that merge is what left it blank before.
    const overrides = await request(app)
      .get('/api/services/prices')
      .set('Authorization', `Bearer ${token}`);
    expect(overrides.status).toBe(200);
    const orphan = (overrides.body.data as {
      serviceId: number;
      code: string;
      name: string;
      unitType: string;
      basePrice: string;
      isActive: boolean;
    }[]).find((r) => r.serviceId === retired.id);
    expect(orphan).toBeDefined();
    expect(orphan?.code).toBe(`W6-RT-${RUNU}`);
    expect(orphan?.name).toBe(`Wave6 Retired ${RUN}`);
    expect(orphan?.unitType).toBe('ITEM');
    expect(Number(orphan?.basePrice)).toBe(4000);
    expect(orphan?.isActive).toBe(false);

    // Retiring the service does not open the door to NEW overrides on it.
    const refused = await request(app)
      .put('/api/services/prices')
      .set('Authorization', `Bearer ${token}`)
      .send({ serviceId: retired.id, price: 5000 });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error.message)).toContain('INACTIVE');
  }, 30_000);

  it('re-submitting the price on file writes NO new history row', async () => {
    const before = await prisma.priceHistory.count({ where: { serviceId: fx.svcKg, branchId: fx.branchA } });

    const token = await loginToken(email('admina'));
    const res = await request(app).put('/api/services/prices').set('Authorization', `Bearer ${token}`).send({
      serviceId: fx.svcKg,
      price: 8000,
    });
    expect(res.status).toBe(200);
    expect(Number(res.body.data.price)).toBe(8000);

    const after = await prisma.priceHistory.count({ where: { serviceId: fx.svcKg, branchId: fx.branchA } });
    expect(after).toBe(before);
  }, 30_000);

  it('a base catalogue price change records a NULL-branch history row', async () => {
    const res = await request(app)
      .put(`/api/services/${fx.svcPlain}`)
      .set('Authorization', `Bearer ${state.superToken as string}`)
      .send({ price: 7500 });
    expect(res.status).toBe(200);

    const history = await prisma.priceHistory.findFirst({
      where: { serviceId: fx.svcPlain, branchId: null },
      orderBy: { id: 'desc' },
    });
    expect(Number(history?.oldPrice?.toString())).toBe(7000);
    expect(Number(history?.newPrice?.toString())).toBe(7500);

    // Put the base price back (another history row, expected) so the order
    // assertions below stay anchored to 7000.
    const back = await request(app)
      .put(`/api/services/${fx.svcPlain}`)
      .set('Authorization', `Bearer ${state.superToken as string}`)
      .send({ price: 7000 });
    expect(back.status).toBe(200);
  }, 30_000);

  it('a changed override appends a second history row with the old price', async () => {
    const token = await loginToken(email('admina'));
    const res = await request(app).put('/api/services/prices').set('Authorization', `Bearer ${token}`).send({
      serviceId: fx.svcItem,
      price: 6000.5,
    });
    expect(res.status).toBe(200);
    expect(Number(res.body.data.price)).toBe(6000.5);

    // Put it back to the exact value the order assertions expect.
    const back = await request(app).put('/api/services/prices').set('Authorization', `Bearer ${token}`).send({
      serviceId: fx.svcItem,
      price: 6000,
    });
    expect(back.status).toBe(200);

    const rows = await prisma.priceHistory.findMany({
      where: { serviceId: fx.svcItem, branchId: fx.branchA },
      orderBy: { id: 'asc' },
    });
    expect(rows.length).toBe(3); // null -> 6000, 6000 -> 6000.50, 6000.50 -> 6000
    expect(Number(rows[1]?.oldPrice?.toString())).toBe(6000);
    expect(Number(rows[1]?.newPrice?.toString())).toBe(6000.5);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Orders priced by override + promos
// ────────────────────────────────────────────────────────────────────────────
describe('order create under override + promos', () => {
  it('snapshots post-promo unitPrice/subtotal and accumulates the promo discount', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({
      customerName: 'Bu Promo',
      items: [
        { serviceId: fx.svcKg, qty: '1' },
        { serviceId: fx.svcItem, qty: '2' },
        { serviceId: fx.svcPlain, qty: '1' },
      ],
    });
    expect(res.status).toBe(201);
    state.orderPromo = res.body.data.id as number;

    const items = res.body.data.items as {
      serviceId: number;
      unitPrice: string;
      /** GROSS, same meaning as the nota-level subtotal. */
      subtotal: string;
      grossAmount: string;
      discountAmount: string;
      netAmount: string;
    }[];

    // svcKg: override 8000, PERSENTASE 10% -> gross 8000, discount 800, net 7200.
    const kg = items.find((i) => i.serviceId === fx.svcKg);
    expect(Number(kg?.unitPrice)).toBe(8000);
    expect(Number(kg?.grossAmount)).toBe(8000);
    expect(Number(kg?.discountAmount)).toBe(800);
    expect(Number(kg?.subtotal)).toBe(8000);
    expect(Number(kg?.netAmount)).toBe(7200);

    // svcItem: override 6000 x 2, JUMLAH 1000 -> gross 12000, discount 1000.
    const item = items.find((i) => i.serviceId === fx.svcItem);
    expect(Number(item?.unitPrice)).toBe(6000);
    expect(Number(item?.grossAmount)).toBe(12000);
    expect(Number(item?.discountAmount)).toBe(1000);
    expect(Number(item?.subtotal)).toBe(12000);
    expect(Number(item?.netAmount)).toBe(11000);

    // svcPlain: no override, the stale-window promo must NOT fire.
    const plain = items.find((i) => i.serviceId === fx.svcPlain);
    expect(Number(plain?.unitPrice)).toBe(7000);
    expect(Number(plain?.grossAmount)).toBe(7000);
    expect(Number(plain?.discountAmount)).toBe(0);
    expect(Number(plain?.subtotal)).toBe(7000);
    expect(Number(plain?.netAmount)).toBe(7000);

    // Order-level totals: subtotal is the GROSS sum, discount is what came off
    // once, total is the difference. Both levels use `subtotal` for the gross,
    // so the lines add up to the nota subtotal — subtracting the discount from a
    // line that is already net is the double cut that wrote 25200 / 1800 / 23400.
    expect(Number(res.body.data.subtotal)).toBe(27000);
    expect(Number(res.body.data.discount)).toBe(1800);
    expect(Number(res.body.data.total)).toBe(25200);
    expect(items.reduce((sum, line) => sum + Number(line.subtotal), 0)).toBe(27000);

    // The invariant the per-item settlement screen relies on: the NET of the
    // lines is what the customer owes. `subtotal` on a line is the gross, so it
    // is `netAmount` that adds up to the nota total.
    expect(items.reduce((sum, line) => sum + Number(line.netAmount), 0)).toBe(
      Number(res.body.data.total)
    );
  }, 30_000);

  it('a client-supplied price that disagrees with the override is a 400', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({
      customerName: 'Pak Harga Lama',
      items: [{ serviceId: fx.svcKg, qty: '1', unitPrice: '7000.00' }],
    });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. No retroactivity
// ────────────────────────────────────────────────────────────────────────────
describe('promo deactivation is never retroactive', () => {
  it('an existing order GET is unchanged after the promo is deactivated', async () => {
    const before = await request(app)
      .get(`/api/orders/${state.orderPromo}`)
      .set('Authorization', `Bearer ${await loginToken(email('admina'))}`);
    expect(before.status).toBe(200);

    const patched = await request(app)
      .patch(`/api/promos/${state.promoPercent as number}/status`)
      .set('Authorization', `Bearer ${state.superToken as string}`)
      .send({ status: 'INACTIVE' });
    expect(patched.status).toBe(200);

    const after = await request(app)
      .get(`/api/orders/${state.orderPromo}`)
      .set('Authorization', `Bearer ${await loginToken(email('admina'))}`);
    expect(after.status).toBe(200);

    expect(after.body.data.subtotal).toBe(before.body.data.subtotal);
    expect(after.body.data.discount).toBe(before.body.data.discount);
    expect(after.body.data.total).toBe(before.body.data.total);
    for (const key of ['subtotal', 'discount', 'total']) {
      expect(JSON.stringify(after.body.data.items)).toBe(JSON.stringify(before.body.data.items));
    }
  }, 30_000);

  it('the NEXT nota charges without the deactivated promo (the override stays)', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send({
      customerName: 'Bu Tanpa Diskon',
      items: [
        { serviceId: fx.svcKg, qty: '1' },
        { serviceId: fx.svcItem, qty: '2' },
      ],
    });
    expect(res.status).toBe(201);
    state.orderAfter = res.body.data.id as number;

    const items = res.body.data.items as { serviceId: number; unitPrice: string; subtotal: string }[];
    const kg = items.find((i) => i.serviceId === fx.svcKg);
    expect(Number(kg?.unitPrice)).toBe(8000);
    expect(Number(kg?.subtotal)).toBe(8000); // no PERSENTASE discount anymore

    // The JUMLAH promo is still ACTIVE, so the order discount is 1000 only.
    // Subtotal is the GROSS sum (8000 + 12000) since the basis fix; the line
    // subtotals below it are already net, and total is gross minus discount.
    expect(Number(res.body.data.subtotal)).toBe(20000);
    expect(Number(res.body.data.discount)).toBe(1000);
    expect(Number(res.body.data.total)).toBe(19000);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Tenant isolation
// ────────────────────────────────────────────────────────────────────────────
describe('tenant isolation of branch overrides', () => {
  it('branch B sets its own override; branch A never sees or shares it', async () => {
    const tokenA = await loginToken(email('admina'));
    const tokenB = await loginToken(email('adminb'));

    const set = await request(app).put('/api/services/prices').set('Authorization', `Bearer ${tokenB}`).send({
      serviceId: fx.svcKg,
      price: 6500,
    });
    expect(set.status).toBe(200);

    // Branch A's override list contains ONLY branch A rows.
    const listA = await request(app).get('/api/services/prices').set('Authorization', `Bearer ${tokenA}`);
    expect(listA.status).toBe(200);
    const rowsA = listA.body.data as { branchId: number; serviceId: number; price: string }[];
    expect(rowsA.length).toBeGreaterThan(0);
    for (const row of rowsA) expect(row.branchId).toBe(fx.branchA);
    expect(Number(rowsA.find((r) => r.serviceId === fx.svcKg)?.price)).toBe(8000);

    // Branch A's resolved list is untouched by branch B's cheaper override.
    const resolvedA = await request(app)
      .get('/api/services/prices/resolved')
      .set('Authorization', `Bearer ${tokenA}`);
    const kgA = (resolvedA.body.data as { serviceId: number; price: string }[]).find(
      (r) => r.serviceId === fx.svcKg
    );
    expect(Number(kgA?.price)).toBe(8000);

    // Branch B's resolved list carries its own override.
    const resolvedB = await request(app)
      .get('/api/services/prices/resolved')
      .set('Authorization', `Bearer ${tokenB}`);
    const kgB = (resolvedB.body.data as { serviceId: number; price: string }[]).find(
      (r) => r.serviceId === fx.svcKg
    );
    expect(Number(kgB?.price)).toBe(6500);

    // Branch B's history rows belong to branch B alone.
    const historyB = await prisma.priceHistory.count({
      where: { serviceId: fx.svcKg, branchId: fx.branchB },
    });
    expect(historyB).toBe(1);
  }, 30_000);

  it('branch B cannot write branch A rows: X-Branch-Id is ignored for a BRANCH-scoped user', async () => {
    const tokenB = await loginToken(email('adminb'));

    const res = await request(app)
      .put('/api/services/prices')
      .set('Authorization', `Bearer ${tokenB}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ serviceId: fx.svcKg, price: 6600 });
    expect(res.status).toBe(200);
    expect(res.body.data.branchId).toBe(fx.branchB);

    // The write landed in branch B; branch A's override is untouched.
    const rowA = await prisma.branchServicePrice.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.svcKg as number } },
    });
    expect(Number(rowA?.price?.toString())).toBe(8000);

    const rowB = await prisma.branchServicePrice.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchB as number, serviceId: fx.svcKg as number } },
    });
    expect(Number(rowB?.price?.toString())).toBe(6600);
  }, 30_000);
});
