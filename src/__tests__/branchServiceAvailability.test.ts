/**
 * Branch-level service availability.
 *
 * WHY THIS SUITE EXISTS
 *
 * `services.is_active` is a GLOBAL switch. Retiring a row there hides it from
 * every branch at once, which is the wrong instrument when one outlet stops
 * selling a service the rest of the chain still sells. `branch_service_prices`
 * now carries `is_active`, and the effective answer is the AND of the two:
 *
 *   * a branch switching a service OFF hides it from ITS OWN sell list only —
 *     `services.is_active` must stay untouched,
 *   * switching off a service the branch never priced creates the override row
 *     at the CATALOGUE price, so the effective price does not move as a side
 *     effect of an availability decision,
 *   * switching ON never creates a row — absence already means active,
 *   * a CENTRALLY retired service cannot be re-enabled by a branch (400): the
 *     central office owns retirement, and a branch flag saying "active" over a
 *     retired row would be a lie the resolver immediately contradicts,
 *   * `GET /api/services/prices/resolved` drops branch-disabled rows by
 *     default (it is the kasir sell list) and flags them under
 *     `?includeInactive=true` with `disabledByBranch` + `globallyActive`, so
 *     the Harga Outlet screen can tell "we turned it off" from "head office
 *     retired it",
 *   * the write path holds on its own: a nota selling a branch-disabled
 *     service is a 400 even when the device's picker is stale.
 *
 * Fixtures are private (branches, role, users, services, template) and removed
 * in `afterAll`, children before parents, so the shared live `laundry_db` is
 * left exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'BranchAvail!Passw0rd';

const email = (label: string) => `ba.${label}.${RUN}@test.local`;

interface Fixtures {
  roleSuper?: number;
  roleBranch?: number;
  branchA?: number;
  branchB?: number;
  userAdminA?: number;
  userAdminB?: number;
  userSuper?: number;
}

const fx: Partial<Fixtures> = {};

const state: {
  /** KG service, base 9000 — the row this suite switches on and off. */
  svcToggle?: number;
  /** KG service, base 11000 — retired centrally by the super admin. */
  svcRetired?: number;
  /** KG service, base 12000 — never priced by any branch. */
  svcBare?: number;
  /** KG service OWNED by branch A — branch A's own private line. */
  svcOwnedA?: number;
  /** KG service OWNED by branch B — the row branch A must never see or touch. */
  svcOwnedB?: number;
} = {};

async function loginToken(address: string): Promise<string> {
  const login = await request(app).post('/api/auth/login').send({ email: address, password: PASSWORD });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

const svcCode = (label: string) => `BA-${label}-${RUNU}`;

async function api(
  token: string,
  method: 'get' | 'post' | 'put' | 'patch',
  path: string,
  body?: Record<string, unknown>,
  branchId?: number
) {
  let req = request(app)[method](path).set('Authorization', `Bearer ${token}`);
  if (branchId !== undefined) req = req.set('X-Branch-Id', String(branchId));
  return body ? req.send(body) : req;
}

const setStatus = (token: string, serviceId: number, isActive: unknown, branchId: number) =>
  api(token, 'patch', `/api/services/prices/${serviceId}/status`, { isActive } as Record<string, unknown>, branchId);

interface ResolvedRow {
  serviceId: number;
  code: string;
  price: string;
  basePrice: string;
  overridden: boolean;
  isActive: boolean;
  globallyActive: boolean;
  disabledByBranch: boolean;
  branchOwned: boolean;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const roleSuper = await prisma.role.upsert({
    where: { name: 'SUPER_ADMIN' },
    update: {},
    create: { name: 'SUPER_ADMIN', isSuper: true, scopeType: 'ALL', isSystem: true },
  });
  fx.roleSuper = roleSuper.id;

  const roleBranch = await prisma.role.create({
    data: { name: `ROLE-BA-BRANCH-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleBranch = roleBranch.id;

  // `branchPrices` canUpdate is the grant the status route checks; orders +
  // payments let the same account write the nota used by the write-path test.
  for (const [menu, flags] of [
    ['branchPrices', { canRead: true, canUpdate: true }],
    ['services', { canRead: true }],
    ['orders', { canRead: true, canCreate: true }],
    ['payments', { canRead: true, canCreate: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: roleBranch.id, menu, ...flags } });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-BA-A-${RUNU}`, name: `BranchAvail A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-BA-B-${RUNU}`, name: `BranchAvail B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `BranchAvail ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.userAdminA = (await mkUser('admina', roleBranch.id, branchA.id)).id;
  fx.userAdminB = (await mkUser('adminb', roleBranch.id, branchB.id)).id;
  fx.userSuper = (await mkUser('super', roleSuper.id, null)).id;

  for (const branchId of [branchA.id, branchB.id]) {
    await prisma.shiftTemplate.create({
      data: {
        branchId,
        name: `Shift All Day ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    });
  }

  const mkService = (label: string, price: string, ownerBranchId: number | null = null) =>
    prisma.service.create({
      data: {
        code: svcCode(label),
        name: `BranchAvail ${label} ${RUN}`,
        unitType: 'KG',
        category: 'FULL_SERVICE',
        price,
        isActive: true,
        branchId: ownerBranchId,
      },
    });

  state.svcToggle = (await mkService('TOGGLE', '9000')).id;
  state.svcRetired = (await mkService('RETIRED', '11000')).id;
  state.svcBare = (await mkService('BARE', '12000')).id;
  // Two PRIVATE lines, one per branch: the ownership rule needs both sides —
  // branch A must see its own and never branch B's.
  state.svcOwnedA = (await mkService('OWNA', '13000', branchA.id)).id;
  state.svcOwnedB = (await mkService('OWNB', '14000', branchB.id)).id;

  // Retire one row centrally, through the API, so the suite exercises the real
  // retirement path rather than a hand-written UPDATE. An ALL-scoped fixture
  // account is used instead of the seeded superadmin: the seed password lives
  // in `.env`, which the test runner does not necessarily load, and a suite
  // that silently depends on it fails for the wrong reason.
  const superToken = await loginToken(email('super'));
  const retire = await api(superToken, 'patch', `/api/services/${state.svcRetired}/status`, {
    status: 'INACTIVE',
  });
  expect(retire.status).toBe(200);
}, 90_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.branchServicePrice.deleteMany({
    where: { OR: [{ branchId: { in: branchIds } }, { serviceId: { in: [state.svcToggle, state.svcBare, state.svcRetired].filter((id): id is number => typeof id === 'number') } }] },
  });
  await prisma.priceHistory.deleteMany({
    where: { serviceId: { in: [state.svcToggle, state.svcBare, state.svcRetired].filter((id): id is number => typeof id === 'number') } },
  });
  await prisma.orderItem.deleteMany({
    where: { serviceId: { in: [state.svcToggle, state.svcBare, state.svcRetired].filter((id): id is number => typeof id === 'number') } },
  });
  await prisma.service.deleteMany({ where: { code: { startsWith: `BA-` } } });
  // The nota written by the order-flow test holds a FK to a shift built from
  // the template below, so it goes first — children before parents.
  const orders = await prisma.order.findMany({
    where: { customerName: { startsWith: 'BranchAvail' } },
    select: { id: true },
  });
  const orderIds = orders.map((row) => row.id);
  if (orderIds.length > 0) {
    // payment_allocations is RESTRICT on both payments and order items, so it
    // must be cleared before either parent is deleted.
    await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
    await prisma.payment.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.orderItem.deleteMany({ where: { orderId: { in: orderIds } } });
    await prisma.order.deleteMany({ where: { id: { in: orderIds } } });
  }

  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: fx.roleBranch } });
  await prisma.role.deleteMany({ where: { id: fx.roleBranch } });
  await prisma.branch.deleteMany({ where: { id: { in: branchIds } } });
}, 90_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Switching a service off is a BRANCH decision, not a retirement
// ────────────────────────────────────────────────────────────────────────────
describe('branch service availability — the flag', () => {
  it('switching a service OFF hides it here and leaves the catalogue flag alone', async () => {
    const token = await loginToken(email('admina'));

    const off = await setStatus(token, state.svcToggle!, false, fx.branchA!);
    expect(off.status).toBe(200);
    const row = off.body.data as ResolvedRow;
    expect(row.isActive).toBe(false);
    // The two flags disagree on purpose: head office still sells it, we do not.
    expect(row.globallyActive).toBe(true);
    expect(row.disabledByBranch).toBe(true);

    // The catalogue row itself is untouched — that is the whole point.
    const service = await prisma.service.findUnique({ where: { id: state.svcToggle } });
    expect(service?.isActive).toBe(true);

    // Default resolved list is the kasir sell list: gone.
    const def = await api(token, 'get', '/api/services/prices/resolved', undefined, fx.branchA);
    expect(def.status).toBe(200);
    expect((def.body.data as ResolvedRow[]).some((r) => r.serviceId === state.svcToggle)).toBe(false);

    // Harga Outlet needs to see what it turned off, flagged.
    const all = await api(
      token,
      'get',
      '/api/services/prices/resolved?includeInactive=true',
      undefined,
      fx.branchA
    );
    const shown = (all.body.data as ResolvedRow[]).find((r) => r.serviceId === state.svcToggle);
    expect(shown).toBeDefined();
    expect(shown!.isActive).toBe(false);
    expect(shown!.globallyActive).toBe(true);
    expect(shown!.disabledByBranch).toBe(true);
  }, 60_000);

  it('switching it back ON restores the sell list without inventing a price', async () => {
    const token = await loginToken(email('admina'));

    const on = await setStatus(token, state.svcToggle!, true, fx.branchA!);
    expect(on.status).toBe(200);
    const row = on.body.data as ResolvedRow;
    expect(row.isActive).toBe(true);
    expect(row.disabledByBranch).toBe(false);
    // The override row was created at the catalogue price, so re-enabling
    // leaves the effective price exactly where it started.
    expect(row.price).toBe('9000');
    expect(row.basePrice).toBe('9000');

    const def = await api(token, 'get', '/api/services/prices/resolved', undefined, fx.branchA);
    expect((def.body.data as ResolvedRow[]).some((r) => r.serviceId === state.svcToggle)).toBe(true);
  }, 60_000);

  it('switching OFF a service the branch never priced stores the catalogue price', async () => {
    const token = await loginToken(email('admina'));

    const before = await prisma.branchServicePrice.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA!, serviceId: state.svcBare! } },
    });
    expect(before).toBeNull();

    const off = await setStatus(token, state.svcBare!, false, fx.branchA!);
    expect(off.status).toBe(200);
    const row = off.body.data as ResolvedRow;
    expect(row.price).toBe('12000');
    expect(row.basePrice).toBe('12000');
    expect(row.isActive).toBe(false);

    const stored = await prisma.branchServicePrice.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA!, serviceId: state.svcBare! } },
    });
    expect(stored?.isActive).toBe(false);
    expect(Number(stored?.price)).toBe(12000);
  }, 60_000);

  it('one branch switching a service off does not touch another branch', async () => {
    const tokenA = await loginToken(email('admina'));
    const tokenB = await loginToken(email('adminb'));

    // svcBare is OFF in branch A from the previous test; branch B never said.
    const listB = await api(tokenB, 'get', '/api/services/prices/resolved', undefined, fx.branchB);
    const inB = (listB.body.data as ResolvedRow[]).find((r) => r.serviceId === state.svcBare);
    expect(inB).toBeDefined();
    expect(inB!.isActive).toBe(true);
    expect(inB!.disabledByBranch).toBe(false);

    // And branch B switching it off leaves branch A's own flag as it was.
    const offB = await setStatus(tokenB, state.svcBare!, false, fx.branchB!);
    expect(offB.status).toBe(200);

    const rowA = await prisma.branchServicePrice.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA!, serviceId: state.svcBare! } },
    });
    const rowB = await prisma.branchServicePrice.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchB!, serviceId: state.svcBare! } },
    });
    expect(rowA?.isActive).toBe(false);
    expect(rowB?.isActive).toBe(false);
    // Two independent decisions that happen to agree — separate rows.
    expect(rowA?.id).not.toBe(rowB?.id);
  }, 60_000);

  it('a centrally retired service cannot be re-enabled by a branch (400)', async () => {
    const token = await loginToken(email('admina'));

    const res = await setStatus(token, state.svcRetired!, true, fx.branchA!);
    expect(res.status).toBe(400);
    expect(String(res.body.error?.message ?? '')).toContain('retired by the central office');

    // Nothing was written: a refused toggle must not leave a row claiming
    // "active" over a retired catalogue entry.
    const row = await prisma.branchServicePrice.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA!, serviceId: state.svcRetired! } },
    });
    expect(row).toBeNull();
  }, 60_000);

  it('rejects an unknown service, a missing flag and a non-boolean flag', async () => {
    const token = await loginToken(email('admina'));

    const unknown = await setStatus(token, 999_999, false, fx.branchA!);
    expect(unknown.status).toBe(404);

    const missing = await setStatus(token, state.svcToggle!, undefined, fx.branchA!);
    expect(missing.status).toBe(400);

    // A string is NOT coerced: `'false'` would otherwise read as truthy and
    // silently re-enable the service.
    const wrongType = await setStatus(token, state.svcToggle!, 'false', fx.branchA!);
    expect(wrongType.status).toBe(400);

    // The schema is strict — an extra key is a typo, not a permission.
    const extra = await api(
      token,
      'patch',
      `/api/services/prices/${state.svcToggle}/status`,
      { isActive: false, serviceId: state.svcToggle },
      fx.branchA
    );
    expect(extra.status).toBe(400);
  }, 60_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. The write path holds on its own — a stale picker cannot slip a nota
// ────────────────────────────────────────────────────────────────────────────
describe('branch service availability — order flow', () => {
  it('a nota selling a branch-disabled service is refused (400)', async () => {
    const token = await loginToken(email('admina'));

    // svcToggle is ACTIVE for branch A at this point — the nota goes through.
    const ok = await api(token, 'post', '/api/orders', {
      customerName: 'BranchAvail Walk-in',
      items: [{ serviceId: state.svcToggle, qty: '1', unitPrice: '9000' }],
    });
    expect(ok.status).toBe(201);

    const off = await setStatus(token, state.svcToggle!, false, fx.branchA!);
    expect(off.status).toBe(200);

    const blocked = await api(token, 'post', '/api/orders', {
      customerName: 'BranchAvail Stale Device',
      items: [{ serviceId: state.svcToggle, qty: '1', unitPrice: '9000' }],
    });
    expect(blocked.status).toBe(400);
    expect(String(blocked.body.error?.message ?? '')).toContain('disabled for this branch');

    // No half-written nota: the refusal happens inside the resolve step, so
    // the order row must not exist.
    const stray = await prisma.order.findFirst({ where: { customerName: 'BranchAvail Stale Device' } });
    expect(stray).toBeNull();
  }, 60_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Ownership: a branch-owned service exists for ONE branch only
//
// The central office creates a catalogue row (branch_id null) and every branch
// inherits it with no per-branch work. A branch that creates its own service
// gets branch_id = its id, and that row must be invisible AND untouchable
// everywhere else: not on a sibling's sell list, not priceable, not toggleable,
// not sellable on a sibling's nota.
// ────────────────────────────────────────────────────────────────────────────
describe('branch-owned services — one branch only', () => {
  it('a branch sees its OWN private service, flagged branchOwned', async () => {
    const token = await loginToken(email('admina'));

    const list = await api(token, 'get', '/api/services/prices/resolved', undefined, fx.branchA);
    expect(list.status).toBe(200);

    const own = (list.body.data as ResolvedRow[]).find((r) => r.serviceId === state.svcOwnedA);
    expect(own).toBeDefined();
    expect(own!.branchOwned).toBe(true);
    expect(own!.isActive).toBe(true);

    // Central catalogue rows are the opposite: visible here, not branch-owned.
    // Asserted as a property of the list rather than by a specific id — the
    // blocks above deliberately switch the suite's own global fixtures off, and
    // the seeded catalogue is what is left.
    expect((list.body.data as ResolvedRow[]).some((r) => r.branchOwned === false)).toBe(true);
  }, 60_000);

  it("another branch's private service is absent from the sell list, even with includeInactive", async () => {
    const token = await loginToken(email('admina'));

    const list = await api(token, 'get', '/api/services/prices/resolved', undefined, fx.branchA);
    expect(list.status).toBe(200);
    expect((list.body.data as ResolvedRow[]).some((r) => r.serviceId === state.svcOwnedB)).toBe(false);

    // Widening to inactive rows must not widen OWNERSHIP: the filter is
    // visibility, not availability, so a sibling's line stays out either way.
    const all = await api(
      token,
      'get',
      '/api/services/prices/resolved?includeInactive=true',
      undefined,
      fx.branchA
    );
    expect(all.status).toBe(200);
    expect((all.body.data as ResolvedRow[]).some((r) => r.serviceId === state.svcOwnedB)).toBe(false);

    // Branch B, of course, does see its own row.
    const tokenB = await loginToken(email('adminb'));
    const listB = await api(tokenB, 'get', '/api/services/prices/resolved', undefined, fx.branchB);
    const ownB = (listB.body.data as ResolvedRow[]).find((r) => r.serviceId === state.svcOwnedB);
    expect(ownB).toBeDefined();
    expect(ownB!.branchOwned).toBe(true);
  }, 60_000);

  it("pricing another branch's private service is refused (403)", async () => {
    const token = await loginToken(email('admina'));

    const res = await api(
      token,
      'put',
      '/api/services/prices',
      { serviceId: state.svcOwnedB, price: '15000' },
      fx.branchA
    );
    expect(res.status).toBe(403);
    expect(String(res.body.error?.message ?? '')).toContain('belongs to another branch');

    // Nothing was written: the refusal comes before the upsert.
    const stray = await prisma.branchServicePrice.findFirst({
      where: { branchId: fx.branchA, serviceId: state.svcOwnedB },
    });
    expect(stray).toBeNull();
  }, 60_000);

  it("toggling another branch's private service is refused (403)", async () => {
    const token = await loginToken(email('admina'));

    const res = await setStatus(token, state.svcOwnedB!, false, fx.branchA!);
    expect(res.status).toBe(403);
    expect(String(res.body.error?.message ?? '')).toContain('belongs to another branch');

    const stray = await prisma.branchServicePrice.findFirst({
      where: { branchId: fx.branchA, serviceId: state.svcOwnedB },
    });
    expect(stray).toBeNull();
  }, 60_000);

  it("a nota selling another branch's private service is refused (400)", async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'post', '/api/orders', {
      customerName: 'BranchAvail Foreign Line',
      items: [{ serviceId: state.svcOwnedB, qty: '1', unitPrice: '14000' }],
    });
    expect(res.status).toBe(400);
    expect(String(res.body.error?.message ?? '')).toContain('belongs to another branch');

    const stray = await prisma.order.findFirst({
      where: { customerName: 'BranchAvail Foreign Line' },
    });
    expect(stray).toBeNull();
  }, 60_000);
});
