/**
 * Phase 3C — branch-owned services + employee/service grants for a branch admin.
 *
 * WHY THIS SUITE EXISTS
 *
 * `services` was strictly GLOBAL: every write was central-office only
 * (`superAdminOnly`). A branch may now keep its OWN private services WITHOUT
 * that opening the shared catalogue:
 *
 *   * a BRANCH-scoped caller creates a service with `branch_id` FORCED to its
 *     own branch (a body `branchId` is ignored server-side);
 *   * it may only UPDATE/retire rows whose `branch_id` equals its branch —
 *     touching a GLOBAL row or another branch's row is a 403;
 *   * GET list for a BRANCH-scoped caller shows GLOBAL rows + its OWN rows,
 *     never another branch's private services;
 *   * an ALL/super caller still creates GLOBAL rows (`branch_id` null);
 *   * a nota can sell a branch-owned service in its OWN branch, and the order
 *     write path refuses another branch's private service (the POS picker
 *     hides it, but the guard holds on its own);
 *   * the ADMIN_CABANG grant matrix carries `employees` canCreate/canUpdate,
 *     so a branch admin files its own staff.
 *
 * Fixtures are private (branches, roles, users, template) and removed in
 * `afterAll`, children before parents, so the shared live `laundry_db` is
 * left exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'BranchSvc!Passw0rd';

const email = (label: string) => `bs.${label}.${RUN}@test.local`;

interface Fixtures {
  roleSuper?: number;
  roleBranch?: number;
  branchA?: number;
  branchB?: number;
  userSuper?: number;
  userAdminA?: number;
  userAdminB?: number;
  template?: number;
}

const fx: Partial<Fixtures> = {};

/** ids of rows created through the API, for targeted cleanup assertions. */
const state: { ownServiceA?: number; ownServiceB?: number; globalService?: number; employeeA?: number } = {};

async function loginToken(address: string): Promise<string> {
  const login = await request(app).post('/api/auth/login').send({ email: address, password: PASSWORD });
  expect(login.status).toBe(200);
  return login.body.data.token as string;
}

const svcCode = (label: string) => `BS-${label}-${RUNU}`;

async function api(token: string, method: 'get' | 'post' | 'put' | 'patch', path: string, body?: Record<string, unknown>) {
  const req = request(app)[method](path).set('Authorization', `Bearer ${token}`);
  return body ? req.send(body) : req;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const roleSuper = await prisma.role.upsert({
    where: { name: 'SUPER_ADMIN' },
    update: {},
    create: { name: 'SUPER_ADMIN', isSuper: true, scopeType: 'ALL', isSystem: true },
  });
  fx.roleSuper = roleSuper.id;

  // A BRANCH-scoped role with the Phase 3C ADMIN_CABANG shape: employees RU
  // and services RCU — the OWNERSHIP rules live in the router/usecase, not
  // in the grants.
  const roleBranch = await prisma.role.create({
    data: { name: `ROLE-BS-BRANCH-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleBranch = roleBranch.id;

  // Orders + payments grants are needed so the branch role can actually WRITE
  // a nota in the order-flow tests below (checkPermission('orders', canCreate)
  // guards POST /api/orders before any branch-service logic runs).
  for (const [menu, flags] of [
    ['employees', { canRead: true, canCreate: true, canUpdate: true }],
    ['services', { canRead: true, canCreate: true, canUpdate: true }],
    ['orders', { canRead: true, canCreate: true }],
    ['payments', { canRead: true, canCreate: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({
      data: { roleId: roleBranch.id, menu, ...flags },
    });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-BS-A-${RUNU}`, name: `BranchSvc A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-BS-B-${RUNU}`, name: `BranchSvc B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `BranchSvc ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.userSuper = (await mkUser('super', roleSuper.id, null)).id;
  fx.userAdminA = (await mkUser('admina', roleBranch.id, branchA.id)).id;
  fx.userAdminB = (await mkUser('adminb', roleBranch.id, branchB.id)).id;

  // One all-day ACTIVE template per branch so a nota resolves a shift.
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
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.employee.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleBranch].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Branch-owned services — create scope
// ────────────────────────────────────────────────────────────────────────────
describe('branch services — create', () => {
  it('a branch admin creates its OWN service with branch_id forced to its branch', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'post', '/api/services', {
      // A client-supplied branchId must be IGNORED — never trusted.
      branchId: fx.branchB,
      code: svcCode('A1'),
      name: `BranchSvc Own ${RUN}`,
      unitType: 'KG',
      category: 'FULL_SERVICE',
      price: 9000,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.service.branchId).toBe(fx.branchA);
    expect(res.body.data.service.code).toBe(svcCode('A1'));

    state.ownServiceA = res.body.data.service.id as number;
  }, 30_000);

  it('a superadmin still creates a GLOBAL service (branch_id null)', async () => {
    const token = await loginToken(email('super'));

    const res = await api(token, 'post', '/api/services', {
      code: svcCode('G1'),
      name: `BranchSvc Global ${RUN}`,
      unitType: 'KG',
      category: 'FULL_SERVICE',
      price: 8000,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.service.branchId).toBeNull();

    state.globalService = res.body.data.service.id as number;
  }, 30_000);

  it('another branch admin creates its own service too (B)', async () => {
    const token = await loginToken(email('adminb'));

    const res = await api(token, 'post', '/api/services', {
      code: svcCode('B1'),
      name: `BranchSvc B Own ${RUN}`,
      unitType: 'KG',
      category: 'FULL_SERVICE',
      price: 12000,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.service.branchId).toBe(fx.branchB);

    state.ownServiceB = res.body.data.service.id as number;
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Branch-owned services — update ownership
// ────────────────────────────────────────────────────────────────────────────
describe('branch services — update ownership', () => {
  it('a branch admin CANNOT update a GLOBAL service (403)', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'put', `/api/services/${state.globalService}`, {
      name: `Hijacked ${RUN}`,
    });

    expect(res.status).toBe(403);
  }, 30_000);

  it('a branch admin CANNOT update ANOTHER branch\'s private service (403)', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'put', `/api/services/${state.ownServiceB}`, {
      name: `Hijacked B ${RUN}`,
    });

    expect(res.status).toBe(403);
  }, 30_000);

  it('a branch admin CAN update its OWN service (200)', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'put', `/api/services/${state.ownServiceA}`, {
      description: 'Edited by the owning branch',
    });

    expect(res.status).toBe(200);
    expect(res.body.data.description).toBe('Edited by the owning branch');
    expect(res.body.data.branchId).toBe(fx.branchA);
  }, 30_000);

  it('a branch admin cannot retire a GLOBAL service via PATCH status (403)', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'patch', `/api/services/${state.globalService}/status`, {
      status: 'INACTIVE',
    });

    expect(res.status).toBe(403);
  }, 30_000);

  it('a superadmin CAN update the global service (200)', async () => {
    const token = await loginToken(email('super'));

    const res = await api(token, 'put', `/api/services/${state.globalService}`, {
      description: 'Central office edit',
    });

    expect(res.status).toBe(200);
    expect(res.body.data.branchId).toBeNull();
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Branch-owned services — list visibility
// ────────────────────────────────────────────────────────────────────────────
describe('branch services — list visibility', () => {
  it('a branch admin sees GLOBAL + its OWN rows, never another branch\'s private rows', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'get', '/api/services?limit=100');
    expect(res.status).toBe(200);

    const items = res.body.data as Array<{ code: string; branchId: number | null }>;
    const codes = items.map((row) => row.code);

    expect(codes).toContain(svcCode('A1'));
    expect(codes).toContain(svcCode('G1'));
    expect(codes).not.toContain(svcCode('B1'));

    // every visible row is either global or this branch's
    for (const row of items) {
      expect(row.branchId === null || row.branchId === fx.branchA).toBe(true);
    }
  }, 30_000);

  it('a superadmin sees every row including both branches\' private services', async () => {
    const token = await loginToken(email('super'));

    const res = await api(token, 'get', '/api/services?limit=100');
    expect(res.status).toBe(200);

    const codes = (res.body.data as Array<{ code: string }>).map((row) => row.code);
    expect(codes).toContain(svcCode('A1'));
    expect(codes).toContain(svcCode('B1'));
    expect(codes).toContain(svcCode('G1'));
  }, 30_000);

  it('a retired branch service is absent by default, alone with ?isActive=false, and back with ?includeInactive=true', async () => {
    const token = await loginToken(email('admina'));
    const code = svcCode('RT');

    const created = await api(token, 'post', '/api/services', {
      code,
      name: `BranchSvc Retired ${RUN}`,
      unitType: 'ITEM',
      category: 'SELF_SERVICE',
      price: 5000,
    });
    expect(created.status).toBe(201);

    const retired = await api(token, 'patch', `/api/services/${created.body.data.service.id}/status`, {
      status: 'INACTIVE',
    });
    expect(retired.status).toBe(200);
    expect(retired.body.data.isActive).toBe(false);

    // Default: a kasir sell list, so the retired row is gone.
    const defaults = await api(token, 'get', '/api/services?limit=100');
    expect((defaults.body.data as Array<{ code: string }>).some((row) => row.code === code)).toBe(false);

    // `isActive=false` is an exact-match filter: ONLY retired rows, which is
    // why an owner screen could never show the whole catalogue with it.
    const onlyRetired = await api(token, 'get', '/api/services?limit=100&isActive=false');
    expect(onlyRetired.status).toBe(200);
    const retiredRows = onlyRetired.body.data as Array<{ code: string; isActive: boolean }>;
    expect(retiredRows.every((row) => row.isActive === false)).toBe(true);
    expect(retiredRows.some((row) => row.code === code)).toBe(true);

    // `includeInactive` widens instead of narrowing: BOTH states, one page.
    const widened = await api(token, 'get', '/api/services?limit=100&includeInactive=true');
    expect(widened.status).toBe(200);
    const allRows = widened.body.data as Array<{ code: string; isActive: boolean }>;
    expect(allRows.some((row) => row.code === code)).toBe(true);
    expect(allRows.some((row) => row.isActive === true)).toBe(true);
    expect(allRows.some((row) => row.isActive === false)).toBe(true);

    // The branch visibility rule still holds on the widened read.
    for (const row of widened.body.data as Array<{ branchId: number | null }>) {
      expect(row.branchId === null || row.branchId === fx.branchA).toBe(true);
    }

    // A value that is not an explicit true/1 must not widen anything.
    const junk = await api(token, 'get', '/api/services?limit=100&includeInactive=yes');
    expect((junk.body.data as Array<{ code: string }>).some((row) => row.code === code)).toBe(false);

    // An explicit status filter still wins over the widening flag — the two
    // query keys cannot contradict each other.
    const both = await api(token, 'get', '/api/services?limit=100&includeInactive=true&isActive=false');
    const bothRows = both.body.data as Array<{ isActive: boolean }>;
    expect(bothRows.every((row) => row.isActive === false)).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Order flow — a branch-owned service is sellable in its own branch only
// ────────────────────────────────────────────────────────────────────────────
describe('branch services — order flow', () => {
  it('a branch admin CAN sell its own service on a nota (201)', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'post', '/api/orders', {
      customerName: 'BranchSvc Walk-in',
      items: [{ serviceId: state.ownServiceA, qty: '2', unitPrice: '9000' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.items[0].serviceId).toBe(state.ownServiceA);
  }, 30_000);

  it('a nota referencing ANOTHER branch\'s private service is blocked (400)', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'post', '/api/orders', {
      customerName: 'BranchSvc Intruder',
      items: [{ serviceId: state.ownServiceB, qty: '1', unitPrice: '12000' }],
    });

    expect(res.status).toBe(400);
    expect((res.body.error?.message ?? '')).toContain('another branch');
  }, 30_000);

  /**
   * JERIGEN is a jerry can: the catalogue accepts the new unit, and the order
   * write path counts it in WHOLE cans — 1.5 cans is a typo, 2 cans is a sale.
   * Both halves live here because the guard only fires on a real order.
   */
  it('a JERIGEN service is created and sells in whole jerry cans only', async () => {
    const token = await loginToken(email('admina'));
    const code = svcCode('J1');

    const created = await api(token, 'post', '/api/services', {
      code,
      name: `BranchSvc Jerigen ${RUN}`,
      unitType: 'JERIGEN',
      category: 'FULL_SERVICE',
      price: 25000,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.service.unitType).toBe('JERIGEN');
    expect(created.body.data.service.code).toBe(code);
    expect(created.body.data.service.branchId).toBe(fx.branchA);

    const serviceId = created.body.data.service.id as number;

    // A fractional can is refused, and the message names the unit.
    const fractional = await api(token, 'post', '/api/orders', {
      customerName: 'BranchSvc Jerigen Half',
      items: [{ serviceId, qty: '1.5', unitPrice: '25000' }],
    });
    expect(fractional.status).toBe(400);
    expect((fractional.body.error?.message ?? '')).toContain('jerry can');

    // Two whole cans go through.
    const whole = await api(token, 'post', '/api/orders', {
      customerName: 'BranchSvc Jerigen Two',
      items: [{ serviceId, qty: '2', unitPrice: '25000' }],
    });
    expect(whole.status).toBe(201);
    expect(whole.body.data.items[0].serviceId).toBe(serviceId);
    expect(whole.body.data.items[0].qty).toBe('2');
  }, 30_000);

  /**
   * LOAD is a machine run: one LOAD is one whole wash/dry cycle, so the guard
   * must refuse 1.5 runs and name the unit, while still letting 2 runs through.
   * Both halves live here because the guard only fires on a real order.
   */
  it('a LOAD service refuses a fractional qty and accepts a whole one', async () => {
    const token = await loginToken(email('admina'));
    const code = svcCode('L1');

    const created = await api(token, 'post', '/api/services', {
      code,
      name: `BranchSvc Load ${RUN}`,
      unitType: 'LOAD',
      category: 'FULL_SERVICE',
      price: 30000,
    });
    expect(created.status).toBe(201);
    expect(created.body.data.service.unitType).toBe('LOAD');

    const serviceId = created.body.data.service.id as number;

    // Half a machine run is a typo, and the message names the unit.
    const fractional = await api(token, 'post', '/api/orders', {
      customerName: 'BranchSvc Load Half',
      items: [{ serviceId, qty: '1.5', unitPrice: '30000' }],
    });
    expect(fractional.status).toBe(400);
    expect(fractional.body.error?.code).toBe('VALIDATION_ERROR');
    expect(fractional.body.error?.message ?? '').toContain('machine load');
    expect(fractional.body.error?.message ?? '').toContain('whole number');

    // Two whole runs go through — the guard must not over-block.
    const whole = await api(token, 'post', '/api/orders', {
      customerName: 'BranchSvc Load Two',
      items: [{ serviceId, qty: '2', unitPrice: '30000' }],
    });
    expect(whole.status).toBe(201);
    expect(whole.body.data.items[0].serviceId).toBe(serviceId);
    expect(whole.body.data.items[0].qty).toBe('2');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Employees — the branch admin files its own staff
// ────────────────────────────────────────────────────────────────────────────
describe('employees grant', () => {
  it('a branch admin creates an employee (201) in its own branch', async () => {
    const token = await loginToken(email('admina'));

    const res = await api(token, 'post', '/api/employees', {
      code: `EMP-BS-A-${RUNU}`,
      name: 'BranchSvc Staff',
      phone: '081233334444',
      position: 'Operator',
      joinedAt: '2024-02-01',
    });

    expect(res.status).toBe(201);
    expect(res.body.data.branchId).toBe(fx.branchA);

    state.employeeA = res.body.data.id as number;
  }, 30_000);
});
