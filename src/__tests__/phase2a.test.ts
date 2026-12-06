/**
 * Phase 2A acceptance gate — branch provisioning by the central office, the
 * branch+admin transaction, and the user-management write side.
 *
 * Same fixture discipline as phase1.test.ts: every row this suite creates is
 * suffixed with a per-run token and deleted again in `afterAll`, so the suite
 * neither depends on nor pollutes the seeded data. It runs over real HTTP
 * against the real Express app and the real MySQL database.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Phase2A!Passw0rd';
const ROTATED_PASSWORD = 'Phase2A!Rotated9';

const email = (label: string) => `p2.${label}.${RUN}@test.local`;
/** The login identity. Derived from the same label so a fixture is easy to trace. */
const uname = (label: string) => `p2${label}${RUN}`.toLowerCase();
const code = (label: string) => `BR-P2-${label}-${RUNU}`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleBranchAdmin: number;
  roleAdminCabang: number;
  roleKasir: number;
  roleSuper: number;
  userSuper: number;
  userAdminA: number;
  userAdminB: number;
}

const fx: Partial<Fixtures> = {};

/** Values a later test needs but that must never be printed. */
const state: { kasirPassword?: string } = {};

async function loginToken(userEmail: string, password: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

/** Same call, but returns the response so a 401 can be asserted. */
function attemptLogin(userEmail: string, password: string) {
  return request(app).post('/api/auth/login').send({ email: userEmail, password });
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4); // low rounds: fixtures only

  // The provisioning usecase looks ADMIN_CABANG up by name; the seeded roles are
  // expected to exist, but the suite stays self-sufficient if the seed has not
  // run on this database yet.
  const ensureRole = (name: string, isSuper: boolean, scopeType: 'ALL' | 'BRANCH') =>
    prisma.role.upsert({
      where: { name },
      update: {},
      create: { name, isSuper, scopeType, isSystem: true },
    });

  const roleAdminCabang = await ensureRole('ADMIN_CABANG', false, 'BRANCH');
  const roleKasir = await ensureRole('KASIR', false, 'BRANCH');
  const roleSuper = await ensureRole('SUPER_ADMIN', true, 'ALL');
  fx.roleAdminCabang = roleAdminCabang.id;
  fx.roleKasir = roleKasir.id;
  fx.roleSuper = roleSuper.id;

  // A branch-scoped admin role that DOES hold create/update on users+branches, so
  // every 403 asserted below is a business rule, not a missing grant.
  const roleBranchAdmin = await prisma.role.create({
    data: {
      name: `ROLE-P2-BRANCHADMIN-${RUN}`,
      isSuper: false,
      scopeType: 'BRANCH',
      isSystem: false,
    },
  });
  fx.roleBranchAdmin = roleBranchAdmin.id;

  for (const menu of ['users', 'branches'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: roleBranchAdmin.id,
        menu,
        canCreate: true,
        canRead: true,
        canUpdate: true,
      },
    });
  }
  // The read-only role picker needs its own grant.
  await prisma.roleMenuGrant.create({
    data: { roleId: roleBranchAdmin.id, menu: 'roles', canRead: true },
  });

  const branchA = await prisma.branch.create({
    data: { code: code('A'), name: `Phase2A Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: code('B'), name: `Phase2A Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `Phase2A ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.userSuper = (await mkUser('super', roleSuper.id, null)).id;
  fx.userAdminA = (await mkUser('adminA', roleBranchAdmin.id, branchA.id)).id;
  fx.userAdminB = (await mkUser('adminB', roleBranchAdmin.id, branchB.id)).id;
}, 60_000);

afterAll(async () => {
  // Users first (they reference branches), then grants, roles and branches.
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleBranchAdmin].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Branch provisioning (central office only)
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/branches', () => {
  it('creates the branch AND its ADMIN_CABANG admin in one transaction, returning the temporary password once', async () => {
    const token = await loginToken(email('super'), PASSWORD);
    const branchCode = code('NEW');
    const adminEmail = email('newadmin');

    const res = await request(app)
      .post('/api/branches')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: branchCode,
        name: `Phase2A New Branch ${RUN}`,
        address: 'Jl. Test 1',
        admin: { name: 'New Branch Admin', email: adminEmail },
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);

    const branch = res.body.data.branch as { id: number; code: string; isCentral: boolean };
    const admin = res.body.data.admin as {
      id: number;
      email: string;
      branchId: number | null;
      roleId: number | null;
    };
    const temporaryPassword = res.body.data.temporaryPassword as string;

    // The branch exists and is a normal (non-central) branch.
    expect(branch.code).toBe(branchCode);
    expect(branch.isCentral).toBe(false);

    // The admin exists, in the new branch, holding ADMIN_CABANG.
    expect(admin.email).toBe(adminEmail);
    expect(admin.branchId).toBe(branch.id);
    expect(admin.roleId).toBe(fx.roleAdminCabang);

    // No password material leaks into the admin projection.
    expect(admin).not.toHaveProperty('password');
    expect(admin).not.toHaveProperty('refreshToken');

    // The temporary password is a real generated secret, present exactly once.
    expect(typeof temporaryPassword).toBe('string');
    expect(temporaryPassword.length).toBeGreaterThanOrEqual(12);
    expect(JSON.stringify(res.body).split('temporaryPassword').length - 1).toBe(1);

    // …and it actually works: the branch admin can sign in immediately.
    const login = await attemptLogin(adminEmail, temporaryPassword);
    expect(login.status).toBe(200);
    expect(login.body.data.user.branchId).toBe(branch.id);

    // Persisted state, read straight from MySQL.
    const stored = await prisma.user.findUnique({
      where: { id: admin.id },
      select: { roleId: true, branchId: true, password: true },
    });
    expect(stored?.roleId).toBe(fx.roleAdminCabang);
    expect(stored?.branchId).toBe(branch.id);
    // The stored value is a bcrypt hash, never the plaintext.
    expect(stored?.password).not.toBe(temporaryPassword);
    expect(stored?.password?.startsWith('$2')).toBe(true);
  }, 30_000);

  it('returns 409 for a duplicate branch code and creates no row', async () => {
    const token = await loginToken(email('super'), PASSWORD);
    const duplicateCode = code('NEW'); // created by the test above

    const before = await prisma.branch.count({ where: { code: duplicateCode } });
    expect(before).toBe(1);

    const res = await request(app)
      .post('/api/branches')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: duplicateCode,
        name: 'Duplicate code attempt',
        admin: { name: 'Ghost Admin', email: email('ghostcode') },
      });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');

    const after = await prisma.branch.count({ where: { code: duplicateCode } });
    expect(after).toBe(before);
    // The admin of the failed attempt must not exist either.
    expect(await prisma.user.count({ where: { email: email('ghostcode') } })).toBe(0);
  }, 30_000);

  it('returns 409 for a duplicate admin email and rolls the whole branch back', async () => {
    const token = await loginToken(email('super'), PASSWORD);
    const freshCode = code('ROLLBACK');

    const res = await request(app)
      .post('/api/branches')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: freshCode,
        name: 'Rollback Branch',
        admin: { name: 'Duplicate Email Admin', email: email('newadmin') },
      });

    expect(res.status).toBe(409);

    // PROOF of rollback: the branch insert that ran before the failing user
    // insert left no trace.
    expect(await prisma.branch.count({ where: { code: freshCode } })).toBe(0);
    expect(await prisma.user.count({ where: { email: email('newadmin') } })).toBe(1);
  }, 30_000);

  it('refuses a BRANCH-scoped admin: provisioning is central-office only', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .post('/api/branches')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: code('DENIED'),
        name: 'Denied Branch',
        admin: { name: 'Denied Admin', email: email('denied') },
      });

    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('central administrators');
    expect(await prisma.branch.count({ where: { code: code('DENIED') } })).toBe(0);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Branch updates (central office only)
// ────────────────────────────────────────────────────────────────────────────
describe('PUT /api/branches/:id and PATCH /api/branches/:id/status', () => {
  it('updates branch profile data for the central office', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const res = await request(app)
      .put(`/api/branches/${fx.branchB}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ name: `Phase2A Branch B renamed ${RUN}` });

    expect(res.status).toBe(200);
    expect(res.body.data.name).toBe(`Phase2A Branch B renamed ${RUN}`);
    // `isCentral` is not settable through the API, even when smuggled in.
    expect(res.body.data.isCentral).toBe(false);
  }, 30_000);

  it('returns 400 for a non-numeric branch id instead of a Prisma crash', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const res = await request(app)
      .put('/api/branches/not-a-number')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Whatever' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  }, 30_000);

  it('refuses to deactivate a branch that still has ACTIVE users (409 with the count)', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const res = await request(app)
      .patch(`/api/branches/${fx.branchA}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'INACTIVE' });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/\d+ active user/);

    const stored = await prisma.branch.findUnique({
      where: { id: fx.branchA as number },
      select: { status: true },
    });
    expect(stored?.status).toBe('ACTIVE');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. User provisioning rules
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/users', () => {
  it('refuses a BRANCH-scoped admin creating a user in ANOTHER branch', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Cross Tenant Kasir',
        username: uname('crossbranch'),
        email: email('crossbranch'),
        roleId: fx.roleKasir,
        branchId: fx.branchB,
      });

    expect(res.status).toBe(403);
    expect(await prisma.user.count({ where: { email: email('crossbranch') } })).toBe(0);
  }, 30_000);

  it('refuses a BRANCH-scoped admin creating a central-office account (branchId: null)', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Central Account Attempt',
        username: uname('central'),
        email: email('central'),
        roleId: fx.roleKasir,
        branchId: null,
      });

    expect(res.status).toBe(403);
    expect(await prisma.user.count({ where: { email: email('central') } })).toBe(0);
  }, 30_000);

  it('refuses a BRANCH-scoped admin granting a super role', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Escalation Attempt',
        username: uname('escalate'),
        email: email('escalate'),
        roleId: fx.roleSuper,
        branchId: fx.branchA,
      });

    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('super administrator');
    expect(await prisma.user.count({ where: { email: email('escalate') } })).toBe(0);
  }, 30_000);

  it('lets a BRANCH-scoped admin create a user in its OWN branch, returning the temporary password once', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Own Branch Kasir',
        username: uname('kasirA'),
        email: email('kasirA'),
        roleId: fx.roleKasir,
        branchId: fx.branchA,
      });

    expect(res.status).toBe(201);
    expect(res.body.data.user.branchId).toBe(fx.branchA);
    expect(res.body.data.user.roleId).toBe(fx.roleKasir);
    expect(res.body.data.user).not.toHaveProperty('password');
    expect(JSON.stringify(res.body).split('temporaryPassword').length - 1).toBe(1);

    const temporaryPassword = res.body.data.temporaryPassword as string;
    expect(temporaryPassword.length).toBeGreaterThanOrEqual(12);

    // The generated password works, and the new user is confined to branch A.
    const login = await attemptLogin(email('kasirA'), temporaryPassword);
    expect(login.status).toBe(200);
    expect(login.body.data.user.branchId).toBe(fx.branchA);

    state.kasirPassword = temporaryPassword;
  }, 30_000);

  it('returns 409 for a duplicate username', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Duplicate Username',
        username: uname('kasirA'),
        email: email('kasirAdup'),
        roleId: fx.roleKasir,
        branchId: fx.branchA,
      });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('Username');
    expect(await prisma.user.count({ where: { email: email('kasirAdup') } })).toBe(0);
  }, 30_000);

  it('returns 409 for a duplicate email', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Duplicate Email',
        username: uname('kasirAdup'),
        email: email('kasirA'),
        roleId: fx.roleKasir,
        branchId: fx.branchA,
      });

    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('Email');
    expect(await prisma.user.count({ where: { email: email('kasirA') } })).toBe(1);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Password reset + deactivation
// ────────────────────────────────────────────────────────────────────────────
describe('PUT /api/users/:id/password', () => {
  it('kills the old password and every token issued before the reset', async () => {
    const adminToken = await loginToken(email('adminA'), PASSWORD);
    const kasirId = (await prisma.user.findUnique({
      where: { email: email('kasirA') },
      select: { id: true },
    }))!.id;

    // A session the user already holds — it must die with the reset.
    const oldToken = await loginToken(email('kasirA'), state.kasirPassword as string);

    const res = await request(app)
      .put(`/api/users/${kasirId}/password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ password: ROTATED_PASSWORD });

    expect(res.status).toBe(200);
    // A caller-supplied password is never echoed back.
    expect(res.body.data).not.toHaveProperty('temporaryPassword');
    expect(JSON.stringify(res.body)).not.toContain(ROTATED_PASSWORD);

    // Old password stops working, the new one works.
    expect((await attemptLogin(email('kasirA'), state.kasirPassword as string)).status).toBe(401);
    expect((await attemptLogin(email('kasirA'), ROTATED_PASSWORD)).status).toBe(200);

    // tokenVersion was bumped, so the pre-reset token is refused.
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${oldToken}`);
    expect(me.status).toBe(401);

    state.kasirPassword = ROTATED_PASSWORD;
  }, 30_000);

  it('generates a temporary password when the payload omits one', async () => {
    const adminToken = await loginToken(email('adminA'), PASSWORD);
    const kasirId = (await prisma.user.findUnique({
      where: { email: email('kasirA') },
      select: { id: true },
    }))!.id;

    const res = await request(app)
      .put(`/api/users/${kasirId}/password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({});

    expect(res.status).toBe(200);
    const temporaryPassword = res.body.data.temporaryPassword as string;
    expect(typeof temporaryPassword).toBe('string');
    expect(temporaryPassword.length).toBeGreaterThanOrEqual(12);
    expect(JSON.stringify(res.body).split('temporaryPassword').length - 1).toBe(1);

    expect((await attemptLogin(email('kasirA'), temporaryPassword)).status).toBe(200);
    state.kasirPassword = temporaryPassword;
  }, 30_000);

  it('refuses to reset a password in another branch (403)', async () => {
    const adminToken = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .put(`/api/users/${fx.userAdminB}/password`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ password: ROTATED_PASSWORD });

    expect(res.status).toBe(403);
  }, 30_000);
});

describe('PATCH /api/users/:id/status', () => {
  it('deactivates a user: no further login and existing tokens are refused', async () => {
    const adminToken = await loginToken(email('adminA'), PASSWORD);
    const kasirId = (await prisma.user.findUnique({
      where: { email: email('kasirA') },
      select: { id: true },
    }))!.id;

    const liveToken = await loginToken(email('kasirA'), state.kasirPassword as string);

    const res = await request(app)
      .patch(`/api/users/${kasirId}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'INACTIVE' });

    expect(res.status).toBe(200);
    expect(res.body.data.status).toBe('INACTIVE');

    expect((await attemptLogin(email('kasirA'), state.kasirPassword as string)).status).toBe(401);

    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${liveToken}`);
    expect(me.status).toBe(401);
  }, 30_000);

  it('refuses self-deactivation (400)', async () => {
    const adminToken = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .patch(`/api/users/${fx.userAdminA}/status`)
      .set('Authorization', `Bearer ${adminToken}`)
      .send({ status: 'INACTIVE' });

    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('your own account');

    const stored = await prisma.user.findUnique({
      where: { id: fx.userAdminA as number },
      select: { status: true },
    });
    expect(stored?.status).toBe('ACTIVE');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Single-user read + role picker
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/users/:id', () => {
  it('returns 404 (not 403) for a user in another branch', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .get(`/api/users/${fx.userAdminB}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('NOT_FOUND');
  }, 30_000);

  it('returns its own branch row without secrets or a temporary password', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .get(`/api/users/${fx.userAdminA}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(fx.userAdminA);
    expect(res.body.data).not.toHaveProperty('password');
    expect(res.body.data).not.toHaveProperty('refreshToken');
    expect(res.body.data).not.toHaveProperty('temporaryPassword');
  }, 30_000);

  it('returns 400 for a non-numeric id', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app)
      .get('/api/users/not-a-number')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(400);
  }, 30_000);
});

describe('GET /api/roles', () => {
  it('returns the role picker without any password field', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const res = await request(app).get('/api/roles').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const roles = res.body.data as { id: number; name: string; isSuper: boolean; scopeType: string }[];
    expect(Array.isArray(roles)).toBe(true);

    const names = roles.map((r) => r.name);
    expect(names).toContain('ADMIN_CABANG');
    expect(names).toContain('KASIR');
    expect(names).toContain('SUPER_ADMIN');

    for (const role of roles) {
      expect(Object.keys(role).sort()).toEqual(['id', 'isSuper', 'name', 'scopeType']);
      expect(role).not.toHaveProperty('password');
    }
  }, 30_000);

  it('is readable by a branch-scoped role holding canRead on roles', async () => {
    const token = await loginToken(email('adminA'), PASSWORD);

    const res = await request(app).get('/api/roles').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  }, 30_000);

  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/roles');
    expect(res.status).toBe(401);
  }, 30_000);
});
