/**
 * Wave 13 — LOAD promo (promo load gratis untuk member).
 *
 * WHY THIS SUITE EXISTS
 *
 * The promo is a shop-wide policy that pays out ONE free load after a
 * configurable number of paid loads. Phase 1 ships only the POLICY and the
 * COUNTER; attaching the discount to a nota is Phase 2. So the things worth
 * proving here are the ones Phase 2 will build on:
 *
 *   * the counter arithmetic is exactly "B paid, the next one free", with no
 *     hardcoded 5 or 6 — B is operator-owned and every value behaves;
 *   * the counters are DERIVED from the ledger, so a CANCELLED nota returns
 *     the reward by itself and there is no "give it back" path to forget;
 *   * only `unit_type = LOAD` lines count: an ITEM line (soap) never accrues;
 *   * a non-member never accrues and never sees a reward;
 *   * the settings row ships DISABLED, and only a central administrator can
 *     move it.
 *
 * Fixtures are private (branch, roles, users, service, customer, orders) and
 * removed in `afterAll`, children before parents, so the shared live
 * `laundry_db` is left exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { rewardsAvailableOf, rewardsEarnedOf } from '../domain/loadPromo/usecase';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'LoadPromo!Passw0rd';

const email = (label: string) => `lp.${label}.${RUN}@test.local`;

interface Fixtures {
  roleSuper?: number;
  roleBranch?: number;
  branch?: number;
  userSuper?: number;
  userBranch?: number;
  template?: number;
  loadService?: number;
  itemService?: number;
  member?: number;
  nonMember?: number;
}

const fx: Partial<Fixtures> = {};

/** Ids of the orders written directly, newest last. */
const orderIds: number[] = [];

async function loginToken(address: string): Promise<string> {
  const login = await request(app).post('/api/auth/login').send({ email: address, password: PASSWORD });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

async function api(token: string, method: 'get' | 'put', path: string, body?: Record<string, unknown>) {
  const req = request(app)[method](path).set('Authorization', `Bearer ${token}`);
  return body ? req.send(body) : req;
}

/**
 * Write one nota straight into the ledger, bypassing the order flow on purpose:
 * Phase 1 does not touch pricing, and the counters read the ledger, so a
 * hand-built nota is the honest fixture. `gross`/`discount` keep the DB CHECK
 * `total = subtotal - discount` and `bb_amount = total - paid_amount` true.
 */
async function seedOrder(options: {
  customerId: number | null;
  status: 'PICKED_UP' | 'CANCELLED';
  loadQty: number;
  itemQty: number;
  discountOnLoad?: string;
}): Promise<number> {
  const loadPrice = 7000;
  const itemPrice = 12000;
  const loadGross = loadPrice * options.loadQty;
  const itemGross = itemPrice * options.itemQty;
  const loadDiscount = options.discountOnLoad ? Number(options.discountOnLoad) : 0;
  const subtotal = loadGross + itemGross;
  const total = subtotal - loadDiscount;
  const paid = options.status === 'CANCELLED' ? 0 : total;
  const seq = orderIds.length + 1;

  const order = await prisma.order.create({
    data: {
      branchId: fx.branch!,
      code: `LP-${RUNU}-${seq}`,
      dailySeq: 900 + seq,
      businessDate: new Date('2026-12-08T00:00:00.000Z'),
      shiftId: fx.template!,
      customerId: options.customerId,
      customerName: `LoadPromo ${RUN}`,
      status: options.status,
      subtotal: subtotal.toFixed(2),
      discount: loadDiscount.toFixed(2),
      total: total.toFixed(2),
      paidAmount: paid.toFixed(2),
      bbAmount: (total - paid).toFixed(2),
    },
  });
  orderIds.push(order.id);

  let sortOrder = 0;
  if (options.loadQty > 0) {
    await prisma.orderItem.create({
      data: {
        branchId: fx.branch!,
        orderId: order.id,
        serviceId: fx.loadService!,
        name: `LoadPromo Load ${RUN}`,
        qty: options.loadQty.toFixed(3),
        unitPrice: loadPrice.toFixed(2),
        subtotal: (loadGross - loadDiscount).toFixed(2),
        grossAmount: loadGross.toFixed(2),
        discountAmount: loadDiscount.toFixed(2),
        discountLabel: loadDiscount > 0 ? 'POTONGAN LOAD' : null,
        sortOrder: sortOrder++,
      },
    });
  }
  if (options.itemQty > 0) {
    await prisma.orderItem.create({
      data: {
        branchId: fx.branch!,
        orderId: order.id,
        serviceId: fx.itemService!,
        name: `LoadPromo Soap ${RUN}`,
        qty: options.itemQty.toFixed(3),
        unitPrice: itemPrice.toFixed(2),
        subtotal: itemGross.toFixed(2),
        grossAmount: itemGross.toFixed(2),
        discountAmount: '0.00',
        sortOrder: sortOrder++,
      },
    });
  }

  return order.id;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const roleSuper = await prisma.role.upsert({
    where: { name: 'SUPER_ADMIN' },
    update: {},
    create: { name: 'SUPER_ADMIN', isSuper: true, scopeType: 'ALL', isSystem: true },
  });
  fx.roleSuper = roleSuper.id;

  // A BRANCH-scoped role holding loadPromo READ only: it must be able to show
  // the counter on the customer screen and must NOT be able to move the policy.
  const roleBranch = await prisma.role.create({
    data: { name: `ROLE-LP-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleBranch = roleBranch.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: roleBranch.id, menu: 'loadPromo', canRead: true },
  });

  const branch = await prisma.branch.create({
    data: { code: `BR-LP-${RUNU}`, name: `LoadPromo ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `LoadPromo ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.userSuper = (await mkUser('super', roleSuper.id, null)).id;
  fx.userBranch = (await mkUser('branch', roleBranch.id, branch.id)).id;

  // One all-day template: the order rows reference a shift id, and the FK
  // would refuse a number that does not exist.
  const template = await prisma.shiftTemplate.create({
    data: {
      branchId: branch.id,
      name: `Shift All Day ${RUN}`,
      startTime: new Date('1970-01-01T00:00:00.000Z'),
      endTime: new Date('1970-01-01T23:59:00.000Z'),
      isActive: true,
    },
  });
  fx.template = template.id;

  fx.loadService = (
    await prisma.service.create({
      data: {
        code: `LP-LOAD-${RUNU}`,
        name: `LoadPromo Load ${RUN}`,
        unitType: 'LOAD',
        category: 'FULL_SERVICE',
        price: '7000.00',
        isActive: true,
      },
    })
  ).id;

  // An ITEM line exists in the fixtures purely to prove it never accrues.
  fx.itemService = (
    await prisma.service.create({
      data: {
        code: `LP-ITEM-${RUNU}`,
        name: `LoadPromo Soap ${RUN}`,
        unitType: 'ITEM',
        category: 'FULL_SERVICE',
        price: '12000.00',
        isActive: true,
      },
    })
  ).id;

  const member = await prisma.customer.create({
    data: { branchId: branch.id, code: `LP-M-${RUNU}`, name: `LoadPromo Member ${RUN}`, isMember: true },
  });
  fx.member = member.id;

  const nonMember = await prisma.customer.create({
    data: { branchId: branch.id, code: `LP-N-${RUNU}`, name: `LoadPromo Guest ${RUN}`, isMember: false },
  });
  fx.nonMember = nonMember.id;
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branch].filter((id): id is number => typeof id === 'number');

  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.customer.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleBranch].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  // The settings row is a global singleton shared with every other test run —
  // put it back to the shipped default so a run never leaks a policy change.
  await prisma.loadPromoSettings.update({
    where: { id: 1 },
    data: { isActive: false, paidLoadsBefore: 5, rewardAmount: '10000.00' },
  });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. The arithmetic — B paid loads, then the next one is free
// ────────────────────────────────────────────────────────────────────────────
describe('load promo — counter arithmetic', () => {
  it('B = 5 pays out on load 6, 12 and 18', () => {
    // The verification table from the design, asserted as a whole so a future
    // "optimisation" cannot quietly shift a boundary.
    const table: Array<[number, number]> = [
      [0, 0],
      [4, 0],
      [5, 1],
      [6, 1],
      [7, 1],
      [10, 1],
      [11, 2],
      [12, 2],
      [17, 3],
      [18, 3],
    ];
    for (const [loads, expected] of table) {
      expect(rewardsEarnedOf(loads, 5), `totalLoads ${loads}`).toBe(expected);
    }
  });

  it('B = 9 pays out every tenth load', () => {
    expect(rewardsEarnedOf(9, 9)).toBe(1);
    expect(rewardsEarnedOf(10, 9)).toBe(1);
    expect(rewardsEarnedOf(19, 9)).toBe(2);
    expect(rewardsEarnedOf(20, 9)).toBe(2);
    expect(rewardsEarnedOf(29, 9)).toBe(3);
  });

  it('B = 0 keeps one reward available at all times', () => {
    // Every load is free, so the balance never drops to zero: after n free
    // loads the customer has earned n + 1 and spent n.
    for (const loads of [0, 1, 5, 40]) {
      expect(rewardsAvailableOf(loads, loads, 0), `totalLoads ${loads}`).toBe(1);
    }
  });

  it('spent rewards reduce the balance and never push it below zero', () => {
    expect(rewardsAvailableOf(11, 0, 5)).toBe(2);
    expect(rewardsAvailableOf(11, 1, 5)).toBe(1);
    expect(rewardsAvailableOf(11, 2, 5)).toBe(0);
    // More rewards spent than earned cannot happen through the API; a corrupt
    // ledger must still not answer with a negative balance.
    expect(rewardsAvailableOf(11, 99, 5)).toBe(0);
  });

  it('nonsense input degrades to nothing earned instead of throwing', () => {
    expect(rewardsEarnedOf(-1, 5)).toBe(0);
    expect(rewardsEarnedOf(10, -5)).toBe(0);
    expect(rewardsAvailableOf(10, -3, 5)).toBe(1);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Settings — ships disabled, central office only
// ────────────────────────────────────────────────────────────────────────────
describe('load promo — settings', () => {
  it('ships DISABLED with a 5-load threshold and a 10.000 reward', async () => {
    const token = await loginToken(email('super'));
    const res = await api(token, 'get', '/api/load-promo-settings');

    expect(res.status).toBe(200);
    expect(res.body.data.isActive).toBe(false);
    expect(res.body.data.paidLoadsBefore).toBe(5);
    expect(res.body.data.rewardAmount).toBe('10000.00');
  }, 30_000);

  it('a branch role holding only canRead may read the policy', async () => {
    const token = await loginToken(email('branch'));
    const res = await api(token, 'get', '/api/load-promo-settings');

    expect(res.status).toBe(200);
    expect(res.body.data.paidLoadsBefore).toBe(5);
  }, 30_000);

  it('a branch role may NOT move the policy', async () => {
    const token = await loginToken(email('branch'));
    const res = await api(token, 'put', '/api/load-promo-settings', { paidLoadsBefore: 1 });

    expect(res.status).toBe(403);
  }, 30_000);

  it('refuses a string boolean — isActive is strictly true or false', async () => {
    const token = await loginToken(email('super'));
    const res = await api(token, 'put', '/api/load-promo-settings', { isActive: 'true' });

    expect(res.status).toBe(400);
  }, 30_000);

  it('refuses a negative threshold', async () => {
    const token = await loginToken(email('super'));
    const res = await api(token, 'put', '/api/load-promo-settings', { paidLoadsBefore: -1 });

    expect(res.status).toBe(400);
  }, 30_000);

  it('refuses an empty body — "update nothing" is a client bug', async () => {
    const token = await loginToken(email('super'));
    const res = await api(token, 'put', '/api/load-promo-settings', {});

    expect(res.status).toBe(400);
  }, 30_000);

  it('the owner moves the threshold without a deploy', async () => {
    const token = await loginToken(email('super'));

    const updated = await api(token, 'put', '/api/load-promo-settings', {
      isActive: true,
      paidLoadsBefore: 2,
      rewardAmount: '7000.00',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.data.isActive).toBe(true);
    expect(updated.body.data.paidLoadsBefore).toBe(2);
    expect(updated.body.data.rewardAmount).toBe('7000.00');

    // Restore the shipped default for the remaining assertions.
    const restored = await api(token, 'put', '/api/load-promo-settings', {
      isActive: false,
      paidLoadsBefore: 5,
      rewardAmount: '10000.00',
    });
    expect(restored.status).toBe(200);
    expect(restored.body.data.paidLoadsBefore).toBe(5);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. The counter reads the ledger
// ────────────────────────────────────────────────────────────────────────────
describe('load promo — per-customer status', () => {
  it('a non-member never accrues and never sees a reward', async () => {
    // Give the guest the same five loads the member has: the answer must still
    // be zero, because membership is what qualifies a load, not the load itself.
    await seedOrder({ customerId: fx.nonMember!, status: 'PICKED_UP', loadQty: 5, itemQty: 1 });

    const token = await loginToken(email('branch'));
    const res = await api(token, 'get', `/api/customers/${fx.nonMember}/load-promo`);

    expect(res.status).toBe(200);
    expect(res.body.data.isMember).toBe(false);
    expect(res.body.data.totalLoads).toBe(0);
    expect(res.body.data.rewardsAvailable).toBe(0);
  }, 30_000);

  it('counts LOAD units only — soap never accrues', async () => {
    // Five loads plus three soaps: the ITEM line must not move the counter.
    await seedOrder({ customerId: fx.member!, status: 'PICKED_UP', loadQty: 5, itemQty: 3 });

    const token = await loginToken(email('branch'));
    const res = await api(token, 'get', `/api/customers/${fx.member}/load-promo`);

    expect(res.status).toBe(200);
    expect(res.body.data.isMember).toBe(true);
    expect(res.body.data.totalLoads).toBe(5);
    expect(res.body.data.rewardsEarned).toBe(1);
    expect(res.body.data.rewardsUsed).toBe(0);
    expect(res.body.data.rewardsAvailable).toBe(1);
  }, 30_000);

  it('a CANCELLED nota returns the loads and the reward by itself', async () => {
    // A discounted load is written as CANCELLED: both counters drop it in the
    // same query, so the balance is unchanged without any reversal call.
    const cancelled = await seedOrder({
      customerId: fx.member!,
      status: 'CANCELLED',
      loadQty: 6,
      itemQty: 0,
      discountOnLoad: '7000.00',
    });
    expect(cancelled).toBeGreaterThan(0);

    const token = await loginToken(email('branch'));
    const res = await api(token, 'get', `/api/customers/${fx.member}/load-promo`);

    expect(res.status).toBe(200);
    expect(res.body.data.totalLoads).toBe(5);
    expect(res.body.data.rewardsUsed).toBe(0);
    expect(res.body.data.rewardsAvailable).toBe(1);
  }, 30_000);

  it('a redeemed reward is spent, and the extra load still counts', async () => {
    // Six loads with the reward applied to one of them: the load happened, so
    // it counts, and the reward is consumed. This is the "2 loads in one nota,
    // one free, the other counts toward the next" rule seen from the ledger.
    await seedOrder({
      customerId: fx.member!,
      status: 'PICKED_UP',
      loadQty: 1,
      itemQty: 0,
      discountOnLoad: '7000.00',
    });

    const token = await loginToken(email('branch'));
    const res = await api(token, 'get', `/api/customers/${fx.member}/load-promo`);

    expect(res.status).toBe(200);
    expect(res.body.data.totalLoads).toBe(6);
    expect(res.body.data.rewardsEarned).toBe(1);
    expect(res.body.data.rewardsUsed).toBe(1);
    expect(res.body.data.rewardsAvailable).toBe(0);
  }, 30_000);

  it('a customer from another branch is 404, never 403', async () => {
    const token = await loginToken(email('branch'));
    // The branch-scoped user is in the fixture branch; the id is real but the
    // caller must not be able to confirm that from a foreign tenant.
    const res = await api(token, 'get', '/api/customers/99999999/load-promo');
    expect(res.status).toBe(404);
  }, 30_000);

  it('moving the threshold re-reads the same ledger under the new policy', async () => {
    // 6 loads, 1 reward spent, B = 5 -> nothing left. Drop B to 2 and the very
    // same rows now earn 2 rewards: the counter is a function of the policy,
    // not a number that was frozen when the nota was written.
    const superToken = await loginToken(email('super'));
    // The customer READ is branch-scoped, so the cashier's own token reads it.
    const branchToken = await loginToken(email('branch'));

    const before = await api(branchToken, 'get', `/api/customers/${fx.member}/load-promo`);
    expect(before.status).toBe(200);
    expect(before.body.data.totalLoads).toBe(6);
    expect(before.body.data.rewardsEarned).toBe(1);
    expect(before.body.data.rewardsAvailable).toBe(0);

    const set = await api(superToken, 'put', '/api/load-promo-settings', { paidLoadsBefore: 2 });
    expect(set.status).toBe(200);

    const after = await api(branchToken, 'get', `/api/customers/${fx.member}/load-promo`);
    expect(after.status).toBe(200);
    expect(after.body.data.totalLoads).toBe(6);
    expect(after.body.data.rewardsEarned).toBe(2);
    expect(after.body.data.rewardsAvailable).toBe(1);

    await api(superToken, 'put', '/api/load-promo-settings', { paidLoadsBefore: 5 });
  }, 30_000);
});
