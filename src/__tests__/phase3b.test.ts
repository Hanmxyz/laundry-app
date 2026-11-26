/**
 * Phase 3B acceptance gate — the first TENANT-SCOPED master data:
 * `customers` and `employees`.
 *
 * Same fixture discipline as phase3a.test.ts: every row this suite creates is
 * suffixed with a per-run token and deleted again in `afterAll`, so the suite
 * neither depends on nor pollutes the seeded data. It runs over real HTTP
 * against the real Express app and the real MySQL database.
 *
 * The point of this suite is the TENANCY, not the CRUD. Each assertion below
 * corresponds to a way a multi-tenant API usually leaks:
 *   * a payload-supplied `branchId` (a cross-tenant WRITE),
 *   * a client-supplied `?branchId=` (a cross-tenant READ),
 *   * a 403 on a foreign row (which confirms the row exists elsewhere),
 *   * a global unique on `code` (one branch squatting another's namespace),
 *   * a write with no branch at all (an orphan row nobody can see).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Phase3B!Passw0rd';

const email = (label: string) => `p3b.${label}.${RUN}@test.local`;
const custCode = (label: string) => `P3B-C-${label}-${RUNU}`;
const empCode = (label: string) => `P3B-E-${label}-${RUNU}`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleSuper: number;
  roleBranch: number;
  userSuper: number;
  userAdminA: number;
  userAdminB: number;
}

const fx: Partial<Fixtures> = {};

/** Values a later test needs but that must never be printed. */
const state: {
  customerA?: number;
  customerB?: number;
  employeeA?: number;
  codeA?: string;
} = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4); // low rounds: fixtures only

  const ensureRole = (name: string, isSuper: boolean, scopeType: 'ALL' | 'BRANCH') =>
    prisma.role.upsert({
      where: { name },
      update: {},
      create: { name, isSuper, scopeType, isSystem: true },
    });

  const roleSuper = await ensureRole('SUPER_ADMIN', true, 'ALL');
  fx.roleSuper = roleSuper.id;

  // A BRANCH-scoped role holding the FULL grant on both menus. This is the
  // correct matrix for ADMIN_CABANG: these tables are branch-owned, so unlike
  // the catalogue there is no `superAdminOnly` layer on top.
  const roleBranch = await prisma.role.create({
    data: { name: `ROLE-P3B-BRANCH-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleBranch = roleBranch.id;

  for (const menu of ['customers', 'employees'] as const) {
    await prisma.roleMenuGrant.create({
      data: { roleId: roleBranch.id, menu, canRead: true, canCreate: true, canUpdate: true },
    });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-P3B-A-${RUNU}`, name: `Phase3B Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-P3B-B-${RUNU}`, name: `Phase3B Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `Phase3B ${label}`,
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
}, 60_000);

afterAll(async () => {
  await prisma.customer.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.employee.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleBranch].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Creating a customer — the branch comes from the SESSION
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/customers — tenant resolution', () => {
  it('lets the central office create a customer in the branch it selected with X-Branch-Id', async () => {
    const token = await loginToken(email('super'));

    const res = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ code: custCode('A1'), name: 'Phase3B Customer A1', phone: '081234567890' });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.branchId).toBe(fx.branchA);
    expect(res.body.data.code).toBe(custCode('A1'));

    state.customerA = res.body.data.id as number;
    state.codeA = custCode('A1');
  }, 30_000);

  it('refuses a central-office create with NO branch selected — 400, never an orphan row', async () => {
    const token = await loginToken(email('super'));

    const res = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: custCode('ORPHAN'), name: 'Phase3B Orphan' });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toMatch(/select a branch/i);

    // Nothing was written: the branch is NOT NULL, and a silent null branch
    // would be a row no branch can ever see.
    const count = await prisma.customer.count({ where: { code: custCode('ORPHAN') } });
    expect(count).toBe(0);
  }, 30_000);

  it('pins a branch admin to its OWN branch', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: custCode('A2'), name: 'Phase3B Customer A2' });

    expect(res.status).toBe(201);
    expect(res.body.data.branchId).toBe(fx.branchA);
  }, 30_000);

  it('refuses a smuggled branchId in the payload — 400, the key is not accepted at all', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: custCode('SMUGGLE'), name: 'Phase3B Smuggled', branchId: fx.branchB });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(JSON.stringify(res.body.error)).toMatch(/branchId cannot be set/i);

    // The decisive assertion: no row landed in the OTHER branch.
    const foreign = await prisma.customer.count({ where: { code: custCode('SMUGGLE') } });
    expect(foreign).toBe(0);
  }, 30_000);

  it('ignores a client-supplied ?branchId= on a BRANCH-scoped create', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .post(`/api/customers?branchId=${fx.branchB}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ code: custCode('QS'), name: 'Phase3B Query String' });

    expect(res.status).toBe(201);
    // The query string is NOT a tenant selector for a BRANCH-scoped account.
    expect(res.body.data.branchId).toBe(fx.branchA);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Per-branch uniqueness of `code`
// ────────────────────────────────────────────────────────────────────────────
describe('customer code uniqueness is PER BRANCH', () => {
  it('returns 409 for a duplicate code inside the SAME branch', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: state.codeA, name: 'Phase3B Duplicate' });

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
  }, 30_000);

  it('accepts the SAME code in a DIFFERENT branch', async () => {
    const token = await loginToken(email('adminb'));

    const res = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: state.codeA, name: 'Phase3B Same Code Other Branch' });

    expect(res.status).toBe(201);
    expect(res.body.data.code).toBe(state.codeA);
    expect(res.body.data.branchId).toBe(fx.branchB);

    state.customerB = res.body.data.id as number;
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Cross-tenant access is a 404, and the row is untouched
// ────────────────────────────────────────────────────────────────────────────
describe('cross-tenant access is 404, not 403', () => {
  it('returns 404 when branch B reads branch A customer by id', async () => {
    const token = await loginToken(email('adminb'));

    const res = await request(app)
      .get(`/api/customers/${state.customerA}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  }, 30_000);

  it('returns 404 when branch B updates branch A customer, and the row is unchanged', async () => {
    const token = await loginToken(email('adminb'));

    const res = await request(app)
      .put(`/api/customers/${state.customerA}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Phase3B HIJACKED' });

    expect(res.status).toBe(404);

    const row = await prisma.customer.findUnique({ where: { id: state.customerA as number } });
    expect(row?.name).toBe('Phase3B Customer A1');
    expect(row?.branchId).toBe(fx.branchA);
  }, 30_000);

  it('returns 404 when branch B flips branch A customer status, and the status is unchanged', async () => {
    const token = await loginToken(email('adminb'));

    const res = await request(app)
      .patch(`/api/customers/${state.customerA}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'INACTIVE' });

    expect(res.status).toBe(404);

    const row = await prisma.customer.findUnique({ where: { id: state.customerA as number } });
    expect(row?.status).toBe('ACTIVE');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. List scoping
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/customers — scoped lists', () => {
  it('returns ONLY the caller branch rows for a branch admin', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .get('/api/customers?limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const branchIds = new Set(
      (res.body.data as { branchId: number }[]).map((row) => row.branchId)
    );
    expect(branchIds.size).toBeGreaterThan(0);
    for (const id of branchIds) expect(id).toBe(fx.branchA);
  }, 30_000);

  it('shows both branches to the central office, and one branch with X-Branch-Id', async () => {
    const token = await loginToken(email('super'));

    const all = await request(app)
      .get('/api/customers?limit=100')
      .set('Authorization', `Bearer ${token}`);
    expect(all.status).toBe(200);

    const allBranchIds = new Set(
      (all.body.data as { branchId: number }[]).map((row) => row.branchId)
    );
    expect(allBranchIds.has(fx.branchA as number)).toBe(true);
    expect(allBranchIds.has(fx.branchB as number)).toBe(true);

    const narrowed = await request(app)
      .get('/api/customers?limit=100')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchB));
    expect(narrowed.status).toBe(200);

    const narrowedIds = new Set(
      (narrowed.body.data as { branchId: number }[]).map((row) => row.branchId)
    );
    expect(narrowedIds.size).toBe(1);
    expect(narrowedIds.has(fx.branchB as number)).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Retirement is a status flip
// ────────────────────────────────────────────────────────────────────────────
describe('PATCH /api/customers/:id/status', () => {
  it('hides an INACTIVE row from the default list but shows it with ?status=INACTIVE', async () => {
    const token = await loginToken(email('admina'));

    const flipped = await request(app)
      .patch(`/api/customers/${state.customerA}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'INACTIVE' });
    expect(flipped.status).toBe(200);
    expect(flipped.body.data.status).toBe('INACTIVE');

    const defaults = await request(app)
      .get('/api/customers?limit=100')
      .set('Authorization', `Bearer ${token}`);
    const defaultIds = (defaults.body.data as { id: number }[]).map((row) => row.id);
    expect(defaultIds).not.toContain(state.customerA);

    const retired = await request(app)
      .get('/api/customers?limit=100&status=INACTIVE')
      .set('Authorization', `Bearer ${token}`);
    const retiredIds = (retired.body.data as { id: number }[]).map((row) => row.id);
    expect(retiredIds).toContain(state.customerA);
  }, 30_000);

  it('rejects a non-numeric :id with 400 rather than a Prisma crash', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .get('/api/customers/abc')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 6. Phone normalisation
// ────────────────────────────────────────────────────────────────────────────
describe('phone normalisation', () => {
  it('stores +62 / 628 / 08 forms as ONE canonical 08xx value', async () => {
    const token = await loginToken(email('admina'));

    const international = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: custCode('PH1'), name: 'Phase3B Phone One', phone: '+62 812-3456-7890' });
    expect(international.status).toBe(201);
    expect(international.body.data.phone).toBe('081234567890');

    const countryCode = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: custCode('PH2'), name: 'Phase3B Phone Two', phone: '6281234567890' });
    expect(countryCode.status).toBe(201);
    expect(countryCode.body.data.phone).toBe('081234567890');

    // Two different typings of one number persist identically.
    expect(international.body.data.phone).toBe(countryCode.body.data.phone);
  }, 30_000);

  it('refuses an implausible number with 400', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .post('/api/customers')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: custCode('PHBAD'), name: 'Phase3B Bad Phone', phone: '12345' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error)).toMatch(/phone/i);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 7. Employees — same tenancy, plus a hire-date rule
// ────────────────────────────────────────────────────────────────────────────
describe('employees', () => {
  it('creates an employee in the caller branch with no login account', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: empCode('A1'),
        name: 'Phase3B Rina',
        phone: '081211112222',
        position: 'Operator Shift 1',
        joinedAt: '2024-01-15',
      });

    expect(res.status).toBe(201);
    expect(res.body.data.branchId).toBe(fx.branchA);
    expect(res.body.data.position).toBe('Operator Shift 1');

    state.employeeA = res.body.data.id as number;
  }, 30_000);

  it('refuses a joinedAt in the future with 400', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: empCode('FUTURE'), name: 'Phase3B Future Hire', joinedAt: '2099-01-01' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error)).toMatch(/future/i);
  }, 30_000);

  it('returns only the caller branch rows for a branch admin', async () => {
    const token = await loginToken(email('admina'));

    const res = await request(app)
      .get('/api/employees?limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const branchIds = new Set(
      (res.body.data as { branchId: number }[]).map((row) => row.branchId)
    );
    expect(branchIds.size).toBeGreaterThan(0);
    for (const id of branchIds) expect(id).toBe(fx.branchA);
  }, 30_000);

  it('returns 404 when branch B reads branch A employee', async () => {
    const token = await loginToken(email('adminb'));

    const res = await request(app)
      .get(`/api/employees/${state.employeeA}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
  }, 30_000);
});
