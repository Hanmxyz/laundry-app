/**
 * Wave 13 Phase 2 — the LOAD reward actually lands on a nota.
 *
 * Phase 1 shipped the policy and the derived counter. This suite proves the
 * write side: the discount is attached to ONE line, capped at what that line
 * still owes, and only when every gate is open.
 *
 * What is worth proving, and why each one is here:
 *
 *   * the discount BASIS. Order creation used to sum the POST-promo line
 *     subtotals into `orders.subtotal` and then subtract the promos again into
 *     `orders.discount`, billing the customer twice for the same discount. The
 *     basis is now GROSS, so `subtotal - discount` is what the customer owes;
 *   * the reward goes to the MOST EXPENSIVE LOAD line, so a fixed nominal is
 *     not wasted on a cheap load;
 *   * ONE reward per nota: a second LOAD line in the same nota stays at full
 *     price and still counts toward the next reward;
 *   * the cut is CAPPED at the line and the residue is FORFEITED — a 10.000
 *     reward on a 7.000 load zeroes the line and gives no change, and nothing
 *     leaks onto a sibling line;
 *   * only `unit_type = LOAD` lines are eligible: soap is never discounted;
 *   * members only: a walk-in and a non-member both get nothing;
 *   * `is_active = 0` is a complete no-op, which is the shipped default;
 *   * the threshold is operator-owned — a `paid_loads_before` of 2 pays out on
 *     the third load, so no 5 or 6 is baked into the code;
 *   * a CANCELLED nota returns its reward by itself, because both counters read
 *     the same "not CANCELLED" ledger scope.
 *
 * Fixtures are private (branch, role, user, shift template, services, customers)
 * and removed in `afterAll`, children before parents. The settings singleton is
 * global and shared with every other suite, so it is restored to the shipped
 * default in `afterAll` AND before every test — a leaked active promo would
 * silently discount notas in unrelated suites.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'LoadPromoApply!Passw0rd';

const email = (label: string) => `lpa.${label}.${RUN}@test.local`;

/** Prices the assertions are written against. */
const CHEAP_LOAD = 7000;
const PRICEY_LOAD = 30000;
const SOAP = 12000;

interface Fixtures {
  branch?: number;
  role?: number;
  user?: number;
  template?: number;
  /** LOAD, 7.000 — cheaper than the 10.000 reward, so the cap bites. */
  loadCheap?: number;
  /** LOAD, 30.000 — the line the reward should choose. */
  loadPricey?: number;
  /** ITEM, 12.000 — never eligible, never counted. */
  soap?: number;
}

const fx: Partial<Fixtures> = {};
const seededOrderIds: number[] = [];
let token = '';

/** The policy every other suite expects to find when this one finishes. */
const SHIPPED_POLICY = { isActive: false, paidLoadsBefore: 5, rewardAmount: '10000.00' };

async function setPolicy(next: Partial<typeof SHIPPED_POLICY>): Promise<void> {
  await prisma.loadPromoSettings.update({ where: { id: 1 }, data: next });
}

async function resetPolicy(): Promise<void> {
  await prisma.loadPromoSettings.update({ where: { id: 1 }, data: SHIPPED_POLICY });
}

/**
 * A fresh customer per test.
 *
 * The counters are DERIVED from the ledger, so two tests sharing a customer
 * would share a balance and the second would fail for a reason that has nothing
 * to do with what it asserts.
 */
async function newCustomer(label: string, isMember: boolean): Promise<number> {
  const row = await prisma.customer.create({
    data: {
      branchId: fx.branch!,
      code: `LPA-${label}-${RUNU}`,
      name: `LoadPromoApply ${label} ${RUN}`,
      isMember,
    },
  });
  return row.id;
}

/**
 * Write a nota straight into the ledger: the loads this customer already
 * bought before the test starts.
 *
 * Hand-built on purpose — the point of the test is what the NEXT nota does, and
 * driving five extra orders through the API would only add surface for the test
 * to fail on. `gross`/`discount` keep the DB CHECKs true.
 */
async function seedLoads(
  customerId: number,
  loads: number,
  status: 'PICKED_UP' | 'CANCELLED' = 'PICKED_UP'
): Promise<number> {
  const gross = CHEAP_LOAD * loads;
  const seq = seededOrderIds.length + 1;
  const paid = status === 'CANCELLED' ? 0 : gross;

  const order = await prisma.order.create({
    data: {
      branchId: fx.branch!,
      code: `LPA-${RUNU}-${seq}`,
      dailySeq: seq,
      // A quiet past business date on purpose: the API assigns `daily_seq` per
      // (branch, business date) for TODAY, and seeding into the same date would
      // collide with the nota the test then creates. The counters do not read
      // the business date, only the customer, the branch and the status.
      businessDate: new Date('2026-11-01T00:00:00.000Z'),
      shiftId: fx.template!,
      customerId,
      customerName: `LoadPromoApply ${RUN}`,
      status,
      subtotal: gross.toFixed(2),
      discount: '0.00',
      total: gross.toFixed(2),
      paidAmount: paid.toFixed(2),
      bbAmount: (gross - paid).toFixed(2),
    },
  });
  seededOrderIds.push(order.id);

  await prisma.orderItem.create({
    data: {
      branchId: fx.branch!,
      orderId: order.id,
      serviceId: fx.loadCheap!,
      name: `LoadPromoApply Load ${RUN}`,
      qty: loads.toFixed(3),
      unitPrice: CHEAP_LOAD.toFixed(2),
      subtotal: gross.toFixed(2),
      grossAmount: gross.toFixed(2),
      discountAmount: '0.00',
      sortOrder: 0,
    },
  });

  return order.id;
}

interface NotaLine {
  serviceId: number;
  qty: string;
  /** GROSS, same meaning as `orders.subtotal`. */
  subtotal: string;
  grossAmount: string;
  discountAmount: string;
  discountLabel: string | null;
  /** What the customer pays for this line: `subtotal - discountAmount`. */
  netAmount: string;
}

interface NotaBody {
  id: number;
  subtotal: string;
  discount: string;
  total: string;
  bbAmount: string;
  items: NotaLine[];
}

async function createNota(body: Record<string, unknown>): Promise<NotaBody> {
  const res = await request(app)
    .post('/api/orders')
    .set('Authorization', `Bearer ${token}`)
    .send(body);
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return res.body.data as NotaBody;
}

/**
 * `subtotal - discount` must equal `total`, and the lines must add up on BOTH
 * sides of the cut: `subtotal` is the gross on a line exactly as it is on the
 * nota, and `netAmount` is what the customer pays. Summing the net is what the
 * per-item settlement screen does; summing the gross is what the printed nota's
 * "subtotal" column does. Mixing them is the double-discount bug.
 */
function expectMoneyConsistent(nota: NotaBody): void {
  const cents = (value: string) => Math.round(Number(value) * 100);
  expect(cents(nota.subtotal) - cents(nota.discount)).toBe(cents(nota.total));
  const grossSum = nota.items.reduce((sum, line) => sum + cents(line.subtotal), 0);
  expect(grossSum).toBe(cents(nota.subtotal));
  const netSum = nota.items.reduce((sum, line) => sum + cents(line.netAmount), 0);
  expect(netSum).toBe(cents(nota.total));
  for (const line of nota.items) {
    expect(cents(line.subtotal)).toBe(cents(line.grossAmount));
    expect(cents(line.subtotal) - cents(line.discountAmount)).toBe(cents(line.netAmount));
  }
}

function lineFor(nota: NotaBody, serviceId: number): NotaLine {
  const line = nota.items.find((item) => item.serviceId === serviceId);
  expect(line, `nota should carry a line for service ${serviceId}`).toBeDefined();
  return line!;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-LPA-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: role.id, menu: 'orders', canRead: true, canCreate: true },
  });
  await prisma.roleMenuGrant.create({ data: { roleId: role.id, menu: 'loadPromo', canRead: true } });

  const branch = await prisma.branch.create({
    data: { code: `BR-LPA-${RUNU}`, name: `LoadPromoApply ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: `LoadPromoApply Kasir`,
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  // All-day ACTIVE template: order creation resolves the shift that covers
  // "now", and the seeded notas reference a shift id the FK must find.
  fx.template = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `LPA Shift ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  fx.loadCheap = (
    await prisma.service.create({
      data: {
        code: `LPA-CHEAP-${RUNU}`,
        name: `LoadPromoApply Cheap Load ${RUN}`,
        unitType: 'LOAD',
        category: 'FULL_SERVICE',
        price: CHEAP_LOAD.toFixed(2),
        isActive: true,
      },
    })
  ).id;

  fx.loadPricey = (
    await prisma.service.create({
      data: {
        code: `LPA-PRICEY-${RUNU}`,
        name: `LoadPromoApply Pricey Load ${RUN}`,
        unitType: 'LOAD',
        category: 'FULL_SERVICE',
        price: PRICEY_LOAD.toFixed(2),
        isActive: true,
      },
    })
  ).id;

  fx.soap = (
    await prisma.service.create({
      data: {
        code: `LPA-SOAP-${RUNU}`,
        name: `LoadPromoApply Soap ${RUN}`,
        unitType: 'ITEM',
        category: 'FULL_SERVICE',
        price: SOAP.toFixed(2),
        isActive: true,
      },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('kasir'), password: PASSWORD });
  expect(login.status).toBe(200);
  token = login.body.data.token as string;

  await resetPolicy();
}, 60_000);

beforeEach(async () => {
  // Every test states its own policy; this guarantees a failed test cannot leak
  // an ACTIVE promo into the next one.
  await resetPolicy();
});

afterAll(async () => {
  const branchIds = [fx.branch].filter((id): id is number => typeof id === 'number');

  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.customer.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await resetPolicy();
  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. The shipped default: an inactive promo changes nothing
// ────────────────────────────────────────────────────────────────────────────
describe('load reward — inactive policy', () => {
  it('writes no discount even when the member has a reward waiting', async () => {
    const member = await newCustomer('inactive', true);
    await seedLoads(member, 5);

    // beforeEach restored the shipped policy, which is is_active = 0.
    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });

    const line = lineFor(nota, fx.loadCheap!);
    expect(Number(line.grossAmount)).toBe(CHEAP_LOAD);
    expect(Number(line.discountAmount)).toBe(0);
    // The order payload stringifies the DECIMAL as-is ("7000", not "7000.00") —
    // a pre-existing quirk of this module that phase6.test.ts locks, so the
    // assertions here compare numbers like the rest of the order suites.
    expect(Number(line.subtotal)).toBe(CHEAP_LOAD);
    expect(line.discountLabel).toBeNull();

    expect(Number(nota.subtotal)).toBe(CHEAP_LOAD);
    expect(Number(nota.discount)).toBe(0);
    expect(Number(nota.total)).toBe(CHEAP_LOAD);
    expectMoneyConsistent(nota);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. The reward lands, capped at the line
// ────────────────────────────────────────────────────────────────────────────
describe('load reward — applying it', () => {
  it('zeroes a 7.000 load with a 10.000 reward and forfeits the residue', async () => {
    const member = await newCustomer('capped', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });

    const line = lineFor(nota, fx.loadCheap!);
    // The line still records what it cost before the cut, so a receipt can print
    // "7.000 -> 0" instead of a bare zero.
    expect(Number(line.grossAmount)).toBe(CHEAP_LOAD);
    // Capped at 7.000, not the full 10.000: the other 3.000 is gone, not banked.
    expect(Number(line.discountAmount)).toBe(CHEAP_LOAD);
    expect(Number(line.subtotal)).toBe(CHEAP_LOAD);
    expect(Number(line.netAmount)).toBe(0);
    expect(line.discountLabel).toBe('POTONGAN LOAD KE-6');

    expect(Number(nota.subtotal)).toBe(CHEAP_LOAD);
    expect(Number(nota.discount)).toBe(CHEAP_LOAD);
    expect(Number(nota.total)).toBe(0);
    expectMoneyConsistent(nota);
  }, 30_000);

  it('takes the full nominal off a load that costs more than the reward', async () => {
    const member = await newCustomer('full', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadPricey, qty: '1' }],
    });

    const line = lineFor(nota, fx.loadPricey!);
    expect(Number(line.grossAmount)).toBe(PRICEY_LOAD);
    expect(Number(line.discountAmount)).toBe(10_000);
    expect(Number(line.subtotal)).toBe(PRICEY_LOAD);
    expect(Number(line.netAmount)).toBe(20_000);
    expect(Number(nota.total)).toBe(20_000);
    expectMoneyConsistent(nota);
  }, 30_000);

  it('follows the operator threshold instead of a hardcoded 5', async () => {
    const member = await newCustomer('threshold', true);
    await seedLoads(member, 2);
    await setPolicy({ isActive: true, paidLoadsBefore: 2 });

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });

    const line = lineFor(nota, fx.loadCheap!);
    expect(line.discountLabel).toBe('POTONGAN LOAD KE-3');
    expect(Number(nota.total)).toBe(0);
  }, 30_000);

  /**
   * The cap is the LINE BALANCE, not the unit price.
   *
   * Every other cap test above uses `qty: '1'`, where the two numbers are the
   * same — which is exactly why the contract could claim "capped at the unit
   * price" and no test ever failed. With qty 3 they diverge: 3 x 7.000 = 21.000
   * of balance takes the whole 10.000, while a unit-price cap would have taken
   * 7.000 and silently left 3.000 of the customer's reward unspent.
   */
  it('caps at the line balance, not the unit price, when qty is above 1', async () => {
    const member = await newCustomer('cap-qty', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '3' }],
    });

    const line = lineFor(nota, fx.loadCheap!);
    expect(Number(line.grossAmount)).toBe(CHEAP_LOAD * 3);
    // The full nominal, not the 7.000 unit price.
    expect(Number(line.discountAmount)).toBe(10_000);
    expect(Number(line.subtotal)).toBe(CHEAP_LOAD * 3);
    expect(Number(line.netAmount)).toBe(CHEAP_LOAD * 3 - 10_000);
    expect(line.discountLabel).toBe('POTONGAN LOAD KE-6');

    expect(Number(nota.total)).toBe(CHEAP_LOAD * 3 - 10_000);
    expectMoneyConsistent(nota);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. One reward, one line — the most expensive one
// ────────────────────────────────────────────────────────────────────────────
describe('load reward — one per nota', () => {
  it('discounts the most expensive LOAD line and leaves the sibling at full price', async () => {
    const member = await newCustomer('two-lines', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: member,
      items: [
        { serviceId: fx.loadCheap, qty: '1' },
        { serviceId: fx.loadPricey, qty: '1' },
      ],
    });

    const cheap = lineFor(nota, fx.loadCheap!);
    const pricey = lineFor(nota, fx.loadPricey!);

    // The 30.000 line takes the 10.000, so the nominal is used in full.
    expect(Number(pricey.discountAmount)).toBe(10_000);
    expect(Number(pricey.subtotal)).toBe(PRICEY_LOAD);
    expect(Number(pricey.netAmount)).toBe(20_000);
    expect(pricey.discountLabel).toBe('POTONGAN LOAD KE-6');

    // The 7.000 line pays normally and is NOT labelled — it still counts toward
    // the next reward, because the counter counts loads served.
    expect(Number(cheap.discountAmount)).toBe(0);
    expect(Number(cheap.subtotal)).toBe(CHEAP_LOAD);
    expect(cheap.discountLabel).toBeNull();

    const labelled = nota.items.filter((line) => line.discountLabel !== null);
    expect(labelled).toHaveLength(1);

    expect(Number(nota.discount)).toBe(10_000);
    expect(Number(nota.total)).toBe(CHEAP_LOAD + PRICEY_LOAD - 10_000);
    expectMoneyConsistent(nota);
  }, 30_000);

  /**
   * The ranking key is the GROSS AMOUNT, not the unit price.
   *
   * The test above has both lines at qty 1, where "most expensive" is
   * unambiguous. Here the two keys disagree: 5 x 7.000 = 35.000 has the LOWER
   * unit price, while 1 x 30.000 has the higher one. A device that ranks by
   * unit price puts the reward on the 30.000 line; the server puts it on the
   * 35.000 line. Two tills, two receipts — so the client is told not to predict
   * this at all, and the test pins which line the server actually picks.
   */
  it('ranks by gross amount, so a bigger qty outranks a higher unit price', async () => {
    const member = await newCustomer('rank-gross', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: member,
      items: [
        { serviceId: fx.loadCheap, qty: '5' },
        { serviceId: fx.loadPricey, qty: '1' },
      ],
    });

    const cheap = lineFor(nota, fx.loadCheap!);
    const pricey = lineFor(nota, fx.loadPricey!);

    // 35.000 of balance beats 30.000 of balance despite the cheaper unit price.
    expect(Number(cheap.discountAmount)).toBe(10_000);
    expect(cheap.discountLabel).toBe('POTONGAN LOAD KE-6');

    expect(Number(pricey.discountAmount)).toBe(0);
    expect(pricey.discountLabel).toBeNull();

    expect(Number(nota.total)).toBe(CHEAP_LOAD * 5 + PRICEY_LOAD - 10_000);
    expectMoneyConsistent(nota);
  }, 30_000);

  it('never discounts a non-LOAD line and keeps the reward for later', async () => {
    const member = await newCustomer('soap', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.soap, qty: '1' }],
    });

    const line = lineFor(nota, fx.soap!);
    expect(Number(line.discountAmount)).toBe(0);
    expect(line.discountLabel).toBeNull();
    expect(Number(nota.discount)).toBe(0);
    expect(Number(nota.total)).toBe(SOAP);

    // The balance is untouched: a soap sale neither spends nor earns a load.
    const status = await request(app)
      .get(`/api/customers/${member}/load-promo`)
      .set('Authorization', `Bearer ${token}`);
    expect(status.status).toBe(200);
    expect(status.body.data.totalLoads).toBe(5);
    expect(status.body.data.rewardsUsed).toBe(0);
    expect(status.body.data.rewardsAvailable).toBe(1);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Who is eligible
// ────────────────────────────────────────────────────────────────────────────
describe('load reward — eligibility', () => {
  it('gives a non-member nothing', async () => {
    const guest = await newCustomer('guest', false);
    await seedLoads(guest, 5);
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: guest,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });

    expect(Number(nota.discount)).toBe(0);
    expect(Number(nota.total)).toBe(CHEAP_LOAD);
    expect(nota.items[0].discountLabel).toBeNull();
  }, 30_000);

  it('gives a walk-in nothing', async () => {
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerName: 'Bu Walk In',
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });

    expect(Number(nota.discount)).toBe(0);
    expect(Number(nota.total)).toBe(CHEAP_LOAD);
    expect(nota.items[0].discountLabel).toBeNull();
  }, 30_000);

  it('does not count a CANCELLED nota toward the threshold', async () => {
    const member = await newCustomer('cancelled', true);
    await seedLoads(member, 5, 'CANCELLED');
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });

    expect(Number(nota.discount)).toBe(0);
    expect(Number(nota.total)).toBe(CHEAP_LOAD);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. The balance moves, and it moves once
// ────────────────────────────────────────────────────────────────────────────
describe('load reward — the balance advances', () => {
  it('spends the reward on one nota and charges full price on the next', async () => {
    const member = await newCustomer('advance', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true });

    const first = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });
    expect(Number(first.total)).toBe(0);

    const second = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });
    // 6 loads served, 1 reward spent, B = 5 -> earned 1, available 0.
    expect(Number(second.discount)).toBe(0);
    expect(Number(second.total)).toBe(CHEAP_LOAD);
    expect(second.items[0].discountLabel).toBeNull();

    const status = await request(app)
      .get(`/api/customers/${member}/load-promo`)
      .set('Authorization', `Bearer ${token}`);
    expect(status.body.data.totalLoads).toBe(7);
    expect(status.body.data.rewardsUsed).toBe(1);
    expect(status.body.data.rewardsAvailable).toBe(0);
  }, 30_000);

  it('pays out again on the twelfth load', async () => {
    const member = await newCustomer('twelfth', true);
    await seedLoads(member, 11);
    await setPolicy({ isActive: true });

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });

    expect(nota.items[0].discountLabel).toBe('POTONGAN LOAD KE-12');
    expect(Number(nota.total)).toBe(0);
  }, 30_000);

  it('writes no label when the reward amount is zero', async () => {
    const member = await newCustomer('zero-reward', true);
    await seedLoads(member, 5);
    await setPolicy({ isActive: true, rewardAmount: '0.00' });

    const nota = await createNota({
      customerId: member,
      items: [{ serviceId: fx.loadCheap, qty: '1' }],
    });

    // A 0.00 cut would burn a reward for nothing, so it plans nothing at all.
    expect(nota.items[0].discountLabel).toBeNull();
    expect(Number(nota.total)).toBe(CHEAP_LOAD);

    const status = await request(app)
      .get(`/api/customers/${member}/load-promo`)
      .set('Authorization', `Bearer ${token}`);
    expect(status.body.data.rewardsUsed).toBe(0);
    expect(status.body.data.rewardsAvailable).toBe(1);
  }, 30_000);
});
