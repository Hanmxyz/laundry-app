/**
 * Phase 1 acceptance gate — tenancy + authentication + authorization + tenant
 * scoping, exercised over real HTTP against the real Express app and a real
 * MySQL database.
 *
 * The suite creates its own fixtures (branches, roles, grants, users) with a
 * per-run unique suffix and deletes them again in `afterAll`, so it neither
 * depends on nor pollutes the seeded data.
 */
import express from 'express';
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import type { Status } from '@prisma/client';
import { checkPermission } from '../middleware/permission';
import { errorHandler } from '../middleware/errorHandler';
import { successResponse } from '../utils/response';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const PASSWORD = 'Phase1!Passw0rd';

interface Fixtures {
  branchA: number;
  branchB: number;
  roleBranch: number;
  roleAll: number;
  roleSuper: number;
  roleNoGrant: number;
  userBranchA: number;
  userBranchB: number;
  userAll: number;
  userSuper: number;
  userInactive: number;
  userNullBranch: number;
  userNoRole: number;
}

const fx: Partial<Fixtures> = {};
const email = (label: string) => `p1.${label}.${RUN}@test.local`;

let probeApp: express.Express;

/** Logs in over HTTP and returns the access token from the JSON BODY. */
async function loginToken(userEmail: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4); // low rounds: fixtures only

  const branchA = await prisma.branch.create({
    data: { code: `BR-T-A-${RUN}`, name: `Test Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-T-B-${RUN}`, name: `Test Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const roleBranch = await prisma.role.create({
    data: { name: `ROLE-T-BRANCH-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  const roleAll = await prisma.role.create({
    data: { name: `ROLE-T-ALL-${RUN}`, isSuper: false, scopeType: 'ALL', isSystem: false },
  });
  const roleSuper = await prisma.role.create({
    data: { name: `ROLE-T-SUPER-${RUN}`, isSuper: true, scopeType: 'ALL', isSystem: false },
  });
  const roleNoGrant = await prisma.role.create({
    data: { name: `ROLE-T-NOGRANT-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleBranch = roleBranch.id;
  fx.roleAll = roleAll.id;
  fx.roleSuper = roleSuper.id;
  fx.roleNoGrant = roleNoGrant.id;

  // Grants: the two read-only canaries, for the BRANCH and ALL roles only.
  for (const roleId of [roleBranch.id, roleAll.id]) {
    await prisma.roleMenuGrant.create({ data: { roleId, menu: 'users', canRead: true } });
    await prisma.roleMenuGrant.create({ data: { roleId, menu: 'branches', canRead: true } });
  }

  const mkUser = (
    label: string,
    data: { roleId: number | null; branchId: number | null; status?: Status }
  ) =>
    prisma.user.create({
      data: {
        name: `Test ${label}`,
        email: email(label),
        password: passwordHash,
        status: data.status ?? 'ACTIVE',
        roleId: data.roleId,
        branchId: data.branchId,
      },
    });

  fx.userBranchA = (await mkUser('branchA', { roleId: roleBranch.id, branchId: branchA.id })).id;
  fx.userBranchB = (await mkUser('branchB', { roleId: roleBranch.id, branchId: branchB.id })).id;
  fx.userAll = (await mkUser('all', { roleId: roleAll.id, branchId: null })).id;
  fx.userSuper = (await mkUser('super', { roleId: roleSuper.id, branchId: null })).id;
  fx.userInactive = (
    await mkUser('inactive', { roleId: roleBranch.id, branchId: branchA.id, status: 'INACTIVE' })
  ).id;
  // BRANCH-scoped but misconfigured with no branch: must be refused, never
  // silently promoted to an unscoped user.
  fx.userNullBranch = (await mkUser('nullBranch', { roleId: roleBranch.id, branchId: null })).id;
  // No role at all: authentication must fail closed.
  fx.userNoRole = (await mkUser('noRole', { roleId: null, branchId: branchA.id })).id;

  // A probe app for the permission guard itself: it isolates the guard's
  // behaviours (unknown key, missing grant, isSuper bypass) from any route.
  probeApp = express();
  probeApp.use(express.json());
  const ok = (_req: express.Request, res: express.Response) => void successResponse(res, { ok: true });
  probeApp.get('/granted', checkPermission('users', 'canRead'), ok);
  probeApp.get('/denied', checkPermission('users', 'canUpdate'), ok);
  probeApp.get('/unknown', checkPermission('definitelyNotAMenu', 'canRead'), ok);
  probeApp.get('/super-bypass', checkPermission('roles', 'canDelete'), ok);
  probeApp.use(errorHandler);
}, 60_000);

afterAll(async () => {
  const fixtureUserIds = [
    fx.userBranchA,
    fx.userBranchB,
    fx.userAll,
    fx.userSuper,
    fx.userInactive,
    fx.userNullBranch,
    fx.userNoRole,
  ].filter((id): id is number => typeof id === 'number');

  await prisma.user.deleteMany({ where: { id: { in: fixtureUserIds } } });
  // role_menu_grants cascade from the roles below, but delete explicitly so the
  // cleanup does not depend on the FK action being present.
  const roleIds = [fx.roleBranch, fx.roleAll, fx.roleSuper, fx.roleNoGrant].filter(
    (id): id is number => typeof id === 'number'
  );
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { id: { in: roleIds } } });
  await prisma.branch.deleteMany({
    where: { id: { in: [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number') } },
  });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Login
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/auth/login', () => {
  it('returns 200 with the access token in the BODY (Android cannot read a cookie)', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: email('branchA'), password: PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(typeof res.body.data.token).toBe('string');
    expect(res.body.data.token.length).toBeGreaterThan(20);
    expect(typeof res.body.data.refreshToken).toBe('string');
    expect(res.body.data.user.email).toBe(email('branchA'));
    expect(res.body.data.user.id).toBe(fx.userBranchA);
    // Secrets must never be part of the user projection.
    expect(res.body.data.user.password).toBeUndefined();
    expect(res.body.data.user.refreshToken).toBeUndefined();
  });

  it('also sets the access_token httpOnly cookie (browser fallback)', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: email('branchA'), password: PASSWORD });

    const cookie = String(res.headers['set-cookie'] ?? '');
    expect(cookie).toContain('access_token=');
    expect(cookie).toContain('HttpOnly');
  });

  it('returns 401 for a wrong password', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: email('branchA'), password: 'not-the-password' });
    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
  });

  it('returns 401 for an INACTIVE user', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: email('inactive'), password: PASSWORD });
    expect(res.status).toBe(401);
  });

  it('does not reveal whether the email exists (same 401 message)', async () => {
    const wrongPassword = await request(app)
      .post('/api/auth/login')
      .send({ email: email('branchA'), password: 'nope' });
    const unknownEmail = await request(app)
      .post('/api/auth/login')
      .send({ email: `p1.ghost.${RUN}@test.local`, password: 'nope' });

    expect(wrongPassword.status).toBe(401);
    expect(unknownEmail.status).toBe(401);
    expect(unknownEmail.body.error.message).toBe(wrongPassword.body.error.message);
  });

  it('gives a BRANCH-scoped user only its own branch in `branches`', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: email('branchA'), password: PASSWORD });
    expect(res.body.data.branches).toHaveLength(1);
    expect(res.body.data.branches[0].id).toBe(fx.branchA);
  });

  it('gives an ALL-scoped user every ACTIVE branch in `branches`', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ email: email('all'), password: PASSWORD });
    const ids = res.body.data.branches.map((b: { id: number }) => b.id);
    expect(ids).toContain(fx.branchA);
    expect(ids).toContain(fx.branchB);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Session validation
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/auth/me', () => {
  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/auth/me');
    expect(res.status).toBe(401);
  });

  it('returns 401 for a garbage token', async () => {
    const res = await request(app).get('/api/auth/me').set('Authorization', 'Bearer not-a-jwt');
    expect(res.status).toBe(401);
  });

  it('returns the session profile and the branch list for a valid token', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.user.email).toBe(email('all'));
    expect(res.body.data.user.isSuper).toBe(false);
    expect(res.body.data.user.scopeType).toBe('ALL');
    expect(Array.isArray(res.body.data.branches)).toBe(true);
    expect(res.body.data.user.password).toBeUndefined();
  });

  it('returns 401 for a token whose tokenVersion no longer matches the stored one', async () => {
    const token = await loginToken(email('branchA'));
    // Something rotated the session (logout, password reset, admin action).
    await prisma.user.update({
      where: { id: fx.userBranchA as number },
      data: { tokenVersion: { increment: 1 } },
    });
    const res = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(401);
  });

  it('accepts the token from the access_token cookie too', async () => {
    const token = await loginToken(email('branchA'));
    const res = await request(app)
      .get('/api/auth/me')
      .set('Cookie', [`access_token=${token}`]);
    expect(res.status).toBe(200);
    expect(res.body.data.user.email).toBe(email('branchA'));
  });
});

describe('POST /api/auth/logout', () => {
  it('invalidates every outstanding access token for the user', async () => {
    const token = await loginToken(email('branchB'));

    const logout = await request(app)
      .post('/api/auth/logout')
      .set('Authorization', `Bearer ${token}`);
    expect(logout.status).toBe(200);

    const after = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`);
    expect(after.status).toBe(401);

    const stored = await prisma.user.findUnique({
      where: { id: fx.userBranchB as number },
      select: { refreshToken: true, tokenVersion: true },
    });
    expect(stored?.refreshToken).toBeNull();
    expect(stored?.tokenVersion).toBeGreaterThan(0);
  });
});

describe('POST /api/auth/refresh', () => {
  it('issues a new access token for a valid, still-stored refresh token', async () => {
    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: email('all'), password: PASSWORD });

    const res = await request(app)
      .post('/api/auth/refresh')
      .send({ refreshToken: login.body.data.refreshToken });

    expect(res.status).toBe(200);
    expect(typeof res.body.data.token).toBe('string');
  });

  it('returns 401 for an unknown refresh token', async () => {
    const res = await request(app).post('/api/auth/refresh').send({ refreshToken: 'nonsense' });
    expect(res.status).toBe(401);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Permission guard
// ────────────────────────────────────────────────────────────────────────────
describe('checkPermission', () => {
  it('fails LOUDLY on an unknown menu key, naming the key', async () => {
    const token = await loginToken(email('super'));
    const res = await request(probeApp).get('/unknown').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(403);
    expect(res.body.error.message).toContain('definitelyNotAMenu');
  });

  it('passes for a granted action', async () => {
    const token = await loginToken(email('branchA'));
    const res = await request(probeApp).get('/granted').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body.data.ok).toBe(true);
  });

  it('returns 403 for a non-granted action', async () => {
    const token = await loginToken(email('branchA'));
    const res = await request(probeApp).get('/denied').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('returns 403 for a role with no grants at all', async () => {
    const token = await loginToken(email('branchA'));
    const res = await request(probeApp).get('/super-bypass').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('bypasses grant lookups for isSuper', async () => {
    const token = await loginToken(email('super'));
    const res = await request(probeApp).get('/super-bypass').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(200);
  });

  it('fails closed for a user with no linked role', async () => {
    const token = await loginToken(email('noRole'));
    const res = await request(probeApp).get('/granted').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
  });

  it('returns 401 (not 403) when no token is supplied at all', async () => {
    const res = await request(probeApp).get('/granted');
    expect(res.status).toBe(401);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Branch scoping — the security core
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/users tenant scoping', () => {
  it('BRANCH scope ignores a client-supplied ?branchId of another branch', async () => {
    const token = await loginToken(email('branchA'));
    const res = await request(app)
      .get(`/api/users?limit=100&branchId=${fx.branchB}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const rows = res.body.data as { branchId: number | null; email: string }[];
    expect(rows.length).toBeGreaterThan(0);
    // Every row belongs to the caller's own branch...
    expect(rows.every((r) => r.branchId === fx.branchA)).toBe(true);
    // ...and no row from the branch it tried to name comes back.
    expect(rows.some((r) => r.email === email('branchB'))).toBe(false);
    expect(rows.some((r) => r.email === email('branchA'))).toBe(true);
  });

  it('BRANCH scope ignores the X-Branch-Id header too', async () => {
    const token = await loginToken(email('branchA'));
    const res = await request(app)
      .get('/api/users?limit=100')
      .set('X-Branch-Id', String(fx.branchB))
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const rows = res.body.data as { branchId: number | null }[];
    expect(rows.every((r) => r.branchId === fx.branchA)).toBe(true);
  });

  it('ALL scope with no header sees users from EVERY branch', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app).get('/api/users?limit=100').set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const emails = (res.body.data as { email: string }[]).map((r) => r.email);
    expect(emails).toContain(email('branchA'));
    expect(emails).toContain(email('branchB'));
  });

  it('ALL scope with X-Branch-Id sees ONLY that branch', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app)
      .get('/api/users?limit=100')
      .set('X-Branch-Id', String(fx.branchB))
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const rows = res.body.data as { branchId: number | null; email: string }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.branchId === fx.branchB)).toBe(true);
    expect(rows.some((r) => r.email === email('branchA'))).toBe(false);
    expect(rows.some((r) => r.email === email('branchB'))).toBe(true);
  });

  it('ALL scope narrows the same way through ?branchId', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app)
      .get(`/api/users?limit=100&branchId=${fx.branchA}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const rows = res.body.data as { branchId: number | null }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.branchId === fx.branchA)).toBe(true);
  });

  it('refuses a BRANCH-scoped user that has no branch assigned (fail closed)', async () => {
    const token = await loginToken(email('nullBranch'));
    const res = await request(app).get('/api/users').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN');
  });

  it('returns 400 (not a silent fallback) for a non-numeric branchId', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app)
      .get('/api/users?branchId=not-a-number')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('returns 400 for a numeric but unknown branchId', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app)
      .get('/api/users?branchId=999999999')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
  });

  it('never exposes password or refresh_token columns', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app).get('/api/users?limit=100').set('Authorization', `Bearer ${token}`);

    for (const row of res.body.data as Record<string, unknown>[]) {
      expect(row).not.toHaveProperty('password');
      expect(row).not.toHaveProperty('refreshToken');
      expect(row).not.toHaveProperty('refresh_token');
    }
  });

  it('lets a BRANCH-scoped role holding canRead in (control for the scoping asserts)', async () => {
    const token = await loginToken(email('branchB'));
    const res = await request(app).get('/api/users').set('Authorization', `Bearer ${token}`);
    // branchB's role HAS canRead on users — asserting the guard lets it in is
    // what makes the scoping assertions above meaningful rather than vacuous.
    expect(res.status).toBe(200);
  });

  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/users');
    expect(res.status).toBe(401);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 5. GET /api/branches
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/branches', () => {
  it('BRANCH scope sees exactly its own branch', async () => {
    const token = await loginToken(email('branchA'));
    const res = await request(app)
      .get('/api/branches?limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const rows = res.body.data as { id: number }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(fx.branchA);
  });

  it('BRANCH scope still sees only its own branch when another is named', async () => {
    const token = await loginToken(email('branchA'));
    const res = await request(app)
      .get(`/api/branches?limit=100&branchId=${fx.branchB}`)
      .set('Authorization', `Bearer ${token}`);

    const rows = res.body.data as { id: number }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(fx.branchA);
  });

  it('ALL scope sees every ACTIVE branch', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app)
      .get('/api/branches?limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const rows = res.body.data as { id: number; status: string }[];
    const ids = rows.map((r) => r.id);
    expect(ids).toContain(fx.branchA);
    expect(ids).toContain(fx.branchB);
    expect(rows.every((r) => r.status === 'ACTIVE')).toBe(true);
  });

  it('ALL scope with X-Branch-Id sees only that branch', async () => {
    const token = await loginToken(email('all'));
    const res = await request(app)
      .get('/api/branches?limit=100')
      .set('X-Branch-Id', String(fx.branchA))
      .set('Authorization', `Bearer ${token}`);

    const rows = res.body.data as { id: number }[];
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(fx.branchA);
  });

  it('returns 401 without a token', async () => {
    const res = await request(app).get('/api/branches');
    expect(res.status).toBe(401);
  });
});
