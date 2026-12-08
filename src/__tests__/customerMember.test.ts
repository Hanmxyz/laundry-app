/**
 * Wave 11 — member vs customer.
 *
 * WHY THIS SUITE EXISTS
 *
 * A registered customer and a loyalty punch-card MEMBER are now different
 * things. `customers.is_member` is the split, and it must hold together
 * across three places:
 *
 *   * the customer write side: create/update accept `isMember`, default
 *     false, and the list supports `?isMember=true|false`;
 *   * the loyalty counters: only a MEMBER's LUNAS + PICKED_UP notas earn
 *     qualified stamps (`GET /customers/:id/loyalty` shows 0 for a
 *     non-member);
 *   * the order form checkbox: `POST /orders { becomeMember: true }`
 *     auto-creates a MEMBER row for a walk-in (linked as the nota's
 *     customerId) and promotes an existing non-member row in the same
 *     transaction.
 *
 * Also asserted: the combined `?search=` matches code, name AND phone —
 * the Android `Nama(787)` display is client-side formatting, the server
 * just needs the phone tail digits to find the row.
 *
 * Fixtures are private (branch, role, user, template, service) and removed
 * in `afterAll`, children before parents, so the shared live `laundry_db`
 * is left exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'CustMember!Passw0rd';

const email = (label: string) => `cm.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  /** Role with `customers` canUpdate but NOT canDelete — proves the 403. */
  editRole: number;
  user: number;
  template: number;
  service: number;
}

const fx: Partial<Fixtures> = {};

/** Phones ending in a distinctive tail so `?search=` can find this row. */
const MEMBER_PHONE = '08129999787';
const MEMBER2_PHONE = '08128888787';
const PLAIN_PHONE = '08127777123';

let token = '';
/** Same branch, `customers` canUpdate but NOT canDelete. */
let editToken = '';

async function createOrder(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

async function listCustomers(query: string): Promise<request.Response> {
  return request(app).get(`/api/customers${query}`).set('Authorization', `Bearer ${token}`);
}

async function createCustomer(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/customers').set('Authorization', `Bearer ${token}`).send(body);
}

/**
 * Drive an order to `PICKED_UP` + LUNAS so it would qualify for a stamp —
 * the member gating is the only thing that can keep the count at zero.
 */
async function paidPickedUpOrder(customerId: number): Promise<number> {
  const created = await createOrder({
    customerId,
    items: [{ serviceId: fx.service, qty: '1' }],
    payments: [{ method: 'CASH', amount: '7000' }],
  });
  expect(created.status).toBe(201);
  const id = created.body.data.id as number;

  for (const status of ['DONE', 'PICKED_UP'] as const) {
    const res = await request(app)
      .patch(`/api/orders/${id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status });
    expect(res.status).toBe(200);
  }

  return id;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-CM-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of [
    'orders',
    'payments',
    'receivables',
    'shiftTemplates',
    'branchStock',
    'customers',
    'loyalty',
  ] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: menu !== 'branchStock',
        canUpdate: menu === 'orders' || menu === 'customers',
        // Taking a membership away is a DELETE on the `customers` menu, and it
        // is the ONE menu where canDelete is granted — the route never removes a
        // row, it flips is_member. Without this the whole retirement path would
        // answer 403 and the suite would "pass" by never exercising it.
        canDelete: menu === 'customers',
      },
    });
  }

  // A second role that can EDIT a customer but not RETIRE the membership: the
  // 403 below has to prove the route checks canDelete rather than canUpdate.
  const readOnlyRole = await prisma.role.create({
    data: { name: `ROLE-CM-EDIT-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.editRole = readOnlyRole.id;
  await prisma.roleMenuGrant.create({
    data: {
      roleId: readOnlyRole.id,
      menu: 'customers',
      canRead: true,
      canUpdate: true,
      canDelete: false,
    },
  });

  const branch = await prisma.branch.create({
    data: { code: `BR-CM-${RUNU}`, name: `Customer Member Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Customer Member Kasir',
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
        code: `CM-KG-${RUNU}`,
        name: `Cuci Member ${RUN}`,
        // FULL_SERVICE: paidPickedUpOrder walks DONE -> PICKED_UP, so the
        // nota must be born RECEIVED (instant-DONE is Wave 12).
        category: 'FULL_SERVICE',
        unitType: 'KG',
        price: '7000.00',
        isActive: true,
      },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('kasir'), password: PASSWORD });

  expect(login.status).toBe(200);
  token = login.body.data.token as string;

  await prisma.user.create({
    data: {
      name: 'Customer Editor',
      email: email('editor'),
      password: passwordHash,
      status: 'ACTIVE',
      roleId: readOnlyRole.id,
      branchId: branch.id,
    },
  });

  const editLogin = await request(app)
    .post('/api/auth/login')
    .send({ email: email('editor'), password: PASSWORD });

  expect(editLogin.status).toBe(200);
  editToken = editLogin.body.data.token as string;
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
  // Auto-created members from becomeMember live in this branch too.
  await prisma.customer.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role, fx.editRole].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('customer member flag', () => {
  it('creates a customer with isMember true and one with the default false', async () => {
    const member = await createCustomer({
      code: `CM-MB-${RUNU}`,
      name: `Member Satu ${RUN}`,
      phone: MEMBER_PHONE,
      isMember: true,
    });
    expect(member.status).toBe(201);
    expect(member.body.data.isMember).toBe(true);

    const plain = await createCustomer({
      code: `CM-PL-${RUNU}`,
      name: `Plain Customer ${RUN}`,
      phone: PLAIN_PHONE,
    });
    expect(plain.status).toBe(201);
    // Default: registering alone does not put anyone on the punch-card.
    expect(plain.body.data.isMember).toBe(false);
  }, 30_000);

  it('flips isMember through PUT /customers/:id', async () => {
    const created = await createCustomer({
      code: `CM-FL-${RUNU}`,
      name: `Flip Customer ${RUN}`,
      phone: PLAIN_PHONE,
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id as number;

    const updated = await request(app)
      .put(`/api/customers/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ isMember: true });
    expect(updated.status).toBe(200);
    expect(updated.body.data.isMember).toBe(true);
  }, 30_000);

  it('filters the list with ?isMember=true returning only members', async () => {
    const res = await listCustomers('?isMember=true&limit=100');
    expect(res.status).toBe(200);

    const items = res.body.data as Array<{ name: string; isMember: boolean }>;
    expect(items.length).toBeGreaterThan(0);
    expect(items.every((item) => item.isMember === true)).toBe(true);
    // The plain customer from the first test must NOT be here.
    expect(items.some((item) => item.name === `Plain Customer ${RUN}`)).toBe(false);

    // And the negative filter excludes the member but keeps the plain row.
    const nonMembers = await listCustomers('?isMember=false&limit=100');
    expect(nonMembers.status).toBe(200);
    const nonMemberItems = nonMembers.body.data as Array<{ name: string }>;
    expect(nonMemberItems.some((item) => item.name === `Plain Customer ${RUN}`)).toBe(true);
    expect(nonMemberItems.some((item) => item.name === `Member Satu ${RUN}`)).toBe(false);
  }, 30_000);

  it('finds a member by phone tail digits through the combined search', async () => {
    // The Android screen shows "Nama(787)" — client-side formatting. The
    // server's ?search= matches code, name and phone, so the tail digits
    // alone must find the row.
    const res = await listCustomers(`?search=${MEMBER_PHONE.slice(-3)}&limit=100`);
    expect(res.status).toBe(200);

    const items = res.body.data as Array<{ name: string }>;
    expect(items.some((item) => item.name === `Member Satu ${RUN}`)).toBe(true);
  }, 30_000);
});

describe('becomeMember on order create', () => {
  it('auto-creates a member row for a walk-in and links it as customerId', async () => {
    const res = await createOrder({
      customerName: `Walk In Member ${RUN}`,
      customerPhone: MEMBER2_PHONE,
      becomeMember: true,
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [{ method: 'CASH', amount: '7000' }],
    });

    expect(res.status).toBe(201);
    const customerId = res.body.data.customerId as number;
    expect(customerId).not.toBeNull();

    // The row exists, is a member, carries the walk-in's phone, and follows
    // the CUST-<NNN> per-branch code shape.
    const member = await prisma.customer.findUniqueOrThrow({
      where: { id: customerId },
      select: { code: true, name: true, phone: true, isMember: true, branchId: true, status: true },
    });
    expect(member.isMember).toBe(true);
    expect(member.name).toBe(`Walk In Member ${RUN}`);
    expect(member.phone).toBe(MEMBER2_PHONE);
    expect(member.branchId).toBe(fx.branch);
    expect(member.status).toBe('ACTIVE');
    expect(member.code).toMatch(/^CUST-\d{3}$/);

    // The nota really is linked to it.
    const order = await prisma.order.findUniqueOrThrow({
      where: { id: res.body.data.id as number },
      select: { customerId: true },
    });
    expect(order.customerId).toBe(customerId);
  }, 30_000);

  it('promotes an existing non-member customerId to member in the same transaction', async () => {
    const created = await createCustomer({
      code: `CM-PR-${RUNU}`,
      name: `Promote Customer ${RUN}`,
      phone: PLAIN_PHONE,
    });
    expect(created.status).toBe(201);
    const customerId = created.body.data.id as number;
    expect(created.body.data.isMember).toBe(false);

    const res = await createOrder({
      customerId,
      becomeMember: true,
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [{ method: 'CASH', amount: '7000' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.customerId).toBe(customerId);

    const after = await prisma.customer.findUniqueOrThrow({
      where: { id: customerId },
      select: { isMember: true },
    });
    expect(after.isMember).toBe(true);
  }, 30_000);

  it('allocates the next member code even when an operator-typed code sorts ahead', async () => {
    // Customer codes are compared as STRINGS, so `CUST-ZZ1` sorts ahead of the
    // numeric series. A naive MAX + parseInt over that row yields NaN, which
    // restarts the counter at CUST-001 — the row that already holds it — so
    // every retry hits the same unique violation and the branch can never
    // register another member: 409, five attempts, nothing created.
    // Ensure the branch already holds a numeric code, so a restart at CUST-001
    // would COLLIDE (409) instead of quietly succeeding — that is the failure
    // being reproduced, and it must not depend on which test ran first.
    const existing = await prisma.customer.findMany({
      where: { branchId: fx.branch, code: { startsWith: 'CUST-' } },
      select: { code: true },
    });
    const numericCodes = existing.map((row) => row.code).filter((c) => /^CUST-\d+$/.test(c));
    if (numericCodes.length === 0) {
      const seeded = await createCustomer({
        code: 'CUST-001',
        name: `Seed Series ${RUN}`,
        phone: '08126666001',
      });
      expect(seeded.status).toBe(201);
      numericCodes.push('CUST-001');
    }

    const blocker = await createCustomer({
      code: 'CUST-ZZ1',
      name: `Operator Code ${RUN}`,
      phone: '08126666002',
    });
    expect(blocker.status).toBe(201);

    const expected = `CUST-${String(
      Math.max(...numericCodes.map((c) => Number.parseInt(c.slice('CUST-'.length), 10))) + 1
    ).padStart(3, '0')}`;

    const res = await createOrder({
      customerName: `Walk In After Blocker ${RUN}`,
      customerPhone: '08126666003',
      becomeMember: true,
      items: [{ serviceId: fx.service, qty: '1' }],
      payments: [{ method: 'CASH', amount: '7000' }],
    });

    expect(res.status).toBe(201);
    const customerId = res.body.data.customerId as number;
    expect(customerId).not.toBeNull();

    const member = await prisma.customer.findUniqueOrThrow({
      where: { id: customerId },
      select: { code: true, isMember: true, branchId: true },
    });
    // The numeric series continues past the highest numeric row instead of
    // restarting at 001.
    expect(member.code).toBe(expected);
    expect(member.isMember).toBe(true);
    expect(member.branchId).toBe(fx.branch);
  }, 30_000);

  it('accepts code: null on create and mints the next numeric code', async () => {
    // The Android form builds its payload once and always includes `code`, so an
    // untouched field arrives as null — never as an absent key. A plain
    // `z.string().optional()` reads that null as a type error and 400s the whole
    // registration, which is what made the app believe it could not register
    // customers at all.
    const res = await createCustomer({
      code: null,
      name: `Null Code ${RUN}`,
      phone: '08126666010',
    });

    expect(res.status).toBe(201);
    expect(res.body.data.code).toMatch(/^CUST-\d{3,}$/);
  }, 30_000);

  it('treats code: null on update as "leave the code alone"', async () => {
    const created = await createCustomer({
      code: `CM-NULL-${RUNU}`,
      name: `Null Update ${RUN}`,
      phone: '08126666011',
    });
    expect(created.status).toBe(201);
    const id = created.body.data.id as number;

    const res = await request(app)
      .put(`/api/customers/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ code: null, notes: 'edited' });

    expect(res.status).toBe(200);
    // Untouched, not blanked: `customers.code` is NOT NULL, so a null here can
    // only mean "I am not changing it".
    expect(res.body.data.code).toBe(`CM-NULL-${RUNU}`);
    expect(res.body.data.notes).toBe('edited');
  }, 30_000);

  it('accepts code: null and customerId: null on nota create, but refuses a real code', async () => {
    const ok = await createOrder({
      items: [{ serviceId: fx.service, qty: '1' }],
      customerId: null,
      customerName: `Null Walkin ${RUN}`,
      customerPhone: '08126666012',
      becomeMember: true,
      code: null,
    });
    expect(ok.status).toBe(201);
    expect(ok.body.data.customerId).not.toBeNull();

    // A REAL code is still refused: the member row is minted inside the nota
    // transaction, so a client-chosen code would race the nota and could
    // collide. Only the null that means "no code from me" is tolerated.
    const refused = await createOrder({
      items: [{ serviceId: fx.service, qty: '1' }],
      customerName: `Real Code ${RUN}`,
      code: 'CUST-777',
    });
    expect(refused.status).toBe(400);
    expect(String(refused.body.error.message)).toContain('code cannot be set on a nota');
  }, 30_000);
});

describe('loyalty accrual is gated to members', () => {
  it('shows qualifiedCount 0 for a non-member and counts for a member', async () => {
    // A plain, non-member customer with a LUNAS + PICKED_UP nota.
    const plain = await createCustomer({
      code: `CM-NM-${RUNU}`,
      name: `Non Member ${RUN}`,
      phone: PLAIN_PHONE,
      isMember: false,
    });
    expect(plain.status).toBe(201);
    const plainId = plain.body.data.id as number;

    await paidPickedUpOrder(plainId);

    const plainLoyalty = await request(app)
      .get(`/api/customers/${plainId}/loyalty`)
      .set('Authorization', `Bearer ${token}`);
    expect(plainLoyalty.status).toBe(200);
    // The nota qualifies on every other axis — only the member gate keeps
    // the stamp from accruing.
    expect(plainLoyalty.body.data.qualifiedCount).toBe(0);

    // A member with the same nota shape DOES accrue.
    const member = await createCustomer({
      code: `CM-MM-${RUNU}`,
      name: `Member Dua ${RUN}`,
      phone: MEMBER_PHONE,
      isMember: true,
    });
    expect(member.status).toBe(201);
    const memberId = member.body.data.id as number;

    await paidPickedUpOrder(memberId);

    const memberLoyalty = await request(app)
      .get(`/api/customers/${memberId}/loyalty`)
      .set('Authorization', `Bearer ${token}`);
    expect(memberLoyalty.status).toBe(200);
    expect(memberLoyalty.body.data.qualifiedCount).toBe(1);
  }, 60_000);
});

/**
 * Wave 14 — removing a MEMBERSHIP without touching the customer.
 *
 * The route is `DELETE /api/customers/:id/membership`, and the whole point is
 * what it does NOT do: no row is deleted, `is_member` flips to 0, and every nota
 * that points at the customer keeps both its `customerId` and the name snapshot
 * taken at creation. That is the difference between "this person is no longer a
 * member" and "this person never existed" — and the second one would rewrite
 * history that has already been printed.
 *
 * The guard is the other half: a member still owed a free nota cannot be dropped
 * silently, because the counter is DERIVED from orders and re-enrolling restores
 * it exactly. Forfeiting it therefore has to be an explicit `?force=true`.
 */
describe('membership removal', () => {
  const retire = (id: number, query = '', bearer = token) =>
    request(app)
      .delete(`/api/customers/${id}/membership${query}`)
      .set('Authorization', `Bearer ${bearer}`);

  it('drops the membership and keeps the row, its code and its nota', async () => {
    const created = await createCustomer({ name: `Retired ${RUN}`, isMember: true });
    expect(created.status).toBe(201);
    const id = created.body.data.id as number;
    const code = created.body.data.code as string;

    const res = await retire(id);
    expect(res.status).toBe(200);
    expect(res.body.data.customer.isMember).toBe(false);
    expect(res.body.data.customer.code).toBe(code);
    // Nothing was earned, so nothing was taken.
    expect(res.body.data.forfeited).toEqual({ loadRewards: 0, loyaltyFreeSlots: 0 });

    const row = await request(app)
      .get(`/api/customers/${id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(row.status).toBe(200);
    expect(row.body.data.code).toBe(code);

    // A second call has nothing left to remove — and must not pretend it did.
    const again = await retire(id);
    expect(again.status).toBe(409);
    expect(String(again.body.error.message)).toContain('no membership to remove');
  }, 60_000);

  it('leaves the nota pointing at the customer and still printing its name', async () => {
    const created = await createCustomer({ name: `Retired Nota ${RUN}`, isMember: true });
    expect(created.status).toBe(201);
    const id = created.body.data.id as number;
    const code = created.body.data.code as string;

    const notaId = await paidPickedUpOrder(id);

    // `force` because the nota above may already have earned a free slot
    // (freeEvery is a live setting, not a constant of this suite).
    const res = await retire(id, '?force=true');
    expect(res.status).toBe(200);
    expect(res.body.data.customer.isMember).toBe(false);

    const nota = await request(app)
      .get(`/api/orders/${notaId}`)
      .set('Authorization', `Bearer ${token}`);
    expect(nota.status).toBe(200);
    // The snapshot, not a join: the row still exists, but the printed name comes
    // from orders.customer_name either way.
    expect(nota.body.data.customerName).toBe(`Retired Nota ${RUN}`);
    expect(nota.body.data.customerId).toBe(id);
    expect(nota.body.data.customerCode).toBe(code);
  }, 60_000);

  it('refuses to forfeit a free nota silently, then reports it when forced', async () => {
    const settings = await request(app)
      .get('/api/loyalty-settings')
      .set('Authorization', `Bearer ${token}`);
    expect(settings.status).toBe(200);
    const freeEvery = settings.body.data.freeEvery as number;

    const created = await createCustomer({ name: `Retired Reward ${RUN}`, isMember: true });
    expect(created.status).toBe(201);
    const id = created.body.data.id as number;

    // Exactly one earned slot, whatever the live threshold is.
    for (let i = 0; i < freeEvery; i += 1) await paidPickedUpOrder(id);

    const blocked = await retire(id);
    expect(blocked.status).toBe(409);
    const message = String(blocked.body.error.message);
    expect(message).toContain('Redeem them first');
    expect(message).toContain('?force=true');

    // Still a member: a refused call must not half-apply.
    const row = await request(app)
      .get(`/api/customers/${id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(row.body.data.isMember).toBe(true);

    const forced = await retire(id, '?force=true');
    expect(forced.status).toBe(200);
    expect(forced.body.data.forfeited.loyaltyFreeSlots).toBe(1);

    // The counter is derived, so re-enrolling brings it back untouched.
    const back = await request(app)
      .put(`/api/customers/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ isMember: true });
    expect(back.status).toBe(200);

    const loyalty = await request(app)
      .get(`/api/customers/${id}/loyalty`)
      .set('Authorization', `Bearer ${token}`);
    expect(loyalty.body.data.freeSlotsAvailable).toBe(1);
  }, 120_000);

  it('parses force literally and needs canDelete, not canUpdate', async () => {
    const created = await createCustomer({ name: `Retired Guard ${RUN}`, isMember: true });
    const id = created.body.data.id as number;

    // `Boolean('false')` is true — the flag is compared as a string on purpose.
    const wrong = await retire(id, '?force=1');
    expect(wrong.status).toBe(400);
    expect(String(wrong.body.error.message)).toContain('force must be exactly');

    // canUpdate on `customers` is not enough to take a membership away.
    const refused = await retire(id, '', editToken);
    expect(refused.status).toBe(403);

    // ...and the refused user left the member alone.
    const row = await request(app)
      .get(`/api/customers/${id}`)
      .set('Authorization', `Bearer ${token}`);
    expect(row.body.data.isMember).toBe(true);
  }, 60_000);
});
