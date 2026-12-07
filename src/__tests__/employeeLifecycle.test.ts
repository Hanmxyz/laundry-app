/**
 * Employee lifecycle: username login, deactivation, password reset, deletion.
 *
 * These are the cases the Android employee screen actually drives, and every one
 * of them crosses the employee/user boundary — which is exactly where the two
 * rows can disagree. The suite pins the contract:
 *
 *   * a cashier logs in with a USERNAME and has no email at all;
 *   * `account.email` is refused on provisioning (one identity, not two);
 *   * INACTIVE kills the login AND every token already issued;
 *   * a password reset returns a temporary password exactly once;
 *   * DELETE removes a person with no history, and answers 409 once the login
 *     has recorded anything (a delete would silently null the audit trail);
 *   * a foreign-branch employee is a 404, never a 403.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import request from 'supertest';
import bcrypt from 'bcrypt';
import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Lifecycle!Passw0rd';
const NEW_PASSWORD = 'Lifecycle!Rotated9';

const email = (label: string) => `el.${label}.${RUN}@test.local`;
const uname = (label: string) => `el${label}${RUN}`.toLowerCase();
const empCode = (label: string) => `EL-${label}-${RUNU}`;

let phoneSeq = 0;
const phone = () => `0813${String(40_000_000 + ++phoneSeq).padStart(8, '0')}`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleSuper: number;
  roleKasir: number;
  roleAdmin: number;
}

const fx: Partial<Fixtures> = {};

/** The employee provisioned in the first case, reused by the lifecycle cases. */
const state: { employeeId?: number; accountId?: number; username?: string } = {};

async function loginByUsername(username: string, password: string) {
  return request(app).post('/api/auth/login').send({ username, password });
}

async function superToken(): Promise<string> {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email: email('super'), password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

async function adminToken(): Promise<string> {
  const res = await request(app)
    .post('/api/auth/login')
    .send({ email: email('admin'), password: PASSWORD });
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

  fx.roleSuper = (await ensureRole('SUPER_ADMIN', true, 'ALL')).id;
  fx.roleKasir = (await ensureRole('KASIR', false, 'BRANCH')).id;

  // A BRANCH role that owns the whole employee surface, `canDelete` included —
  // the grant the delete route requires.
  const roleAdmin = await prisma.role.create({
    data: { name: `ROLE-EL-BRANCH-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleAdmin = roleAdmin.id;

  await prisma.roleMenuGrant.create({
    data: {
      roleId: roleAdmin.id,
      menu: 'employees',
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
    },
  });

  const branchA = await prisma.branch.create({
    data: { code: `BR-EL-A-${RUNU}`, name: `Lifecycle Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-EL-B-${RUNU}`, name: `Lifecycle Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `Lifecycle ${label}`,
        username: uname(label),
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  await mkUser('super', fx.roleSuper, null);
  await mkUser('admin', roleAdmin.id, branchA.id);
}, 60_000);

afterAll(async () => {
  // `expenses.branch_id` is ON DELETE RESTRICT, so the history fixture has to go
  // before the branch it points at.
  await prisma.expense.deleteMany({ where: { branchId: { in: [fx.branchA!, fx.branchB!] } } });
  // Match BOTH identities: a counter-provisioned account has no email, and the
  // fixture phones are deterministic, so a leaked row would 409 the next run.
  await prisma.user.deleteMany({
    where: { OR: [{ email: { contains: RUN } }, { username: { contains: RUN } }] },
  });
  await prisma.employee.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: fx.roleAdmin! } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Provisioning: username only
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/employees { account }', () => {
  it('creates a username-only login that can sign in without an email', async () => {
    const token = await superToken();
    const login = uname('kasir');

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({
        code: empCode('KASIR'),
        name: 'Siti Lifecycle',
        phone: phone(),
        position: 'Kasir',
        account: { username: login, password: PASSWORD },
      });

    expect(res.status).toBe(201);
    expect(res.body.data.account.username).toBe(login);
    expect(res.body.data.account.email).toBeNull();

    const auth = await loginByUsername(login, PASSWORD);
    expect(auth.status).toBe(200);
    expect(auth.body.data.user.username).toBe(login);
    expect(auth.body.data.user.email).toBeNull();
    // The role was resolved by NAME, so the client never hardcodes a seed id.
    expect(auth.body.data.user.role.name).toBe('KASIR');

    state.employeeId = res.body.data.employee.id as number;
    state.accountId = res.body.data.account.id as number;
    state.username = login;
  }, 30_000);

  it('refuses an `email` inside the account block — one identity, not two', async () => {
    const token = await superToken();
    const code = empCode('WITHMAIL');

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({
        code,
        name: 'Siti Two Identities',
        phone: phone(),
        account: { username: uname('withmail'), email: email('withmail'), password: PASSWORD },
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    // Nothing written — the rejection happens before the transaction opens.
    expect(await prisma.employee.count({ where: { code } })).toBe(0);
  }, 30_000);

  it('rejects a username that cannot be a login', async () => {
    const token = await superToken();
    const code = empCode('BADNAME');

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({
        code,
        name: 'Siti Bad Name',
        phone: phone(),
        account: { username: 'siti life', password: PASSWORD },
      });

    expect(res.status).toBe(400);
    expect(await prisma.employee.count({ where: { code } })).toBe(0);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Deactivation must reach the LOGIN, not just the payroll row
// ────────────────────────────────────────────────────────────────────────────
describe('PATCH /api/employees/:id/status', () => {
  it('deactivates the login too: no new sign-in and the old token dies', async () => {
    const token = await superToken();
    const live = await loginByUsername(state.username!, PASSWORD);
    expect(live.status).toBe(200);
    const issuedBefore = live.body.data.token as string;

    const off = await request(app)
      .patch(`/api/employees/${state.employeeId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ status: 'INACTIVE' });

    expect(off.status).toBe(200);
    expect(off.body.data.status).toBe('INACTIVE');

    // The account row is what the auth middleware reads.
    const account = await prisma.user.findUnique({ where: { id: state.accountId! } });
    expect(account?.status).toBe('INACTIVE');

    // A token minted while the person was employed must stop working NOW, not
    // in seven days when it expires.
    const reuse = await request(app)
      .get('/api/employees')
      .set('Authorization', `Bearer ${issuedBefore}`)
      .set('X-Branch-Id', String(fx.branchA));
    expect(reuse.status).toBe(401);

    const again = await loginByUsername(state.username!, PASSWORD);
    expect(again.status).toBe(401);

    // The employee row itself is still there — deactivation never deletes.
    expect(await prisma.employee.count({ where: { id: state.employeeId! } })).toBe(1);
  }, 30_000);

  it('reactivates the login as well', async () => {
    const token = await superToken();

    const on = await request(app)
      .patch(`/api/employees/${state.employeeId}/status`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ status: 'ACTIVE' });

    expect(on.status).toBe(200);
    expect((await prisma.user.findUnique({ where: { id: state.accountId! } }))?.status).toBe('ACTIVE');

    const back = await loginByUsername(state.username!, PASSWORD);
    expect(back.status).toBe(200);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Password reset, addressed by EMPLOYEE id
// ────────────────────────────────────────────────────────────────────────────
describe('PUT /api/employees/:id/password', () => {
  it('returns a temporary password once and kills the old one and its tokens', async () => {
    const token = await superToken();
    const before = await loginByUsername(state.username!, PASSWORD);
    expect(before.status).toBe(200);
    const oldToken = before.body.data.token as string;

    const res = await request(app)
      .put(`/api/employees/${state.employeeId}/password`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({});

    expect(res.status).toBe(200);
    const temporaryPassword = res.body.data.temporaryPassword as string;
    expect(typeof temporaryPassword).toBe('string');
    expect(temporaryPassword.length).toBeGreaterThanOrEqual(8);

    // Shown ONCE: nothing on the user row can reproduce it.
    const row = await prisma.user.findUnique({ where: { id: state.accountId! } });
    expect(row?.password).not.toBe(temporaryPassword);

    const fresh = await loginByUsername(state.username!, temporaryPassword);
    expect(fresh.status).toBe(200);

    const stale = await loginByUsername(state.username!, PASSWORD);
    expect(stale.status).toBe(401);

    const reuse = await request(app)
      .get('/api/employees')
      .set('Authorization', `Bearer ${oldToken}`)
      .set('X-Branch-Id', String(fx.branchA));
    expect(reuse.status).toBe(401);
  }, 30_000);

  it('accepts a caller-supplied password without echoing it back', async () => {
    const token = await superToken();

    const res = await request(app)
      .put(`/api/employees/${state.employeeId}/password`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ password: NEW_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.data.temporaryPassword).toBeUndefined();
    expect(JSON.stringify(res.body)).not.toContain(NEW_PASSWORD);

    const auth = await loginByUsername(state.username!, NEW_PASSWORD);
    expect(auth.status).toBe(200);
  }, 30_000);

  it('answers 404 for an employee with no login at all', async () => {
    const token = await superToken();
    const bare = await prisma.employee.create({
      data: {
        branchId: fx.branchA!,
        code: empCode('NOLOGIN'),
        name: 'Siti No Login',
        phone: phone(),
        status: 'ACTIVE',
      },
    });

    const res = await request(app)
      .put(`/api/employees/${bare.id}/password`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({});

    expect(res.status).toBe(404);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Delete: only for someone with no history
// ────────────────────────────────────────────────────────────────────────────
describe('DELETE /api/employees/:id', () => {
  it('answers 409 once the login has recorded an expense', async () => {
    const token = await superToken();

    await prisma.expense.create({
      data: {
        branchId: fx.branchA!,
        category: 'TEST',
        amount: '1000.00',
        note: 'lifecycle history fixture',
        recordedBy: state.accountId!,
      },
    });

    const res = await request(app)
      .delete(`/api/employees/${state.employeeId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA));

    expect(res.status).toBe(409);
    expect(res.body.error.message).toContain('INACTIVE');
    // Both rows survive: a refused delete must not half-apply.
    expect(await prisma.employee.count({ where: { id: state.employeeId! } })).toBe(1);
    expect(await prisma.user.count({ where: { id: state.accountId! } })).toBe(1);
  }, 30_000);

  it('deletes a fresh employee and its login together', async () => {
    const token = await superToken();
    const code = empCode('DELETE');
    const login = uname('delete');

    const created = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({
        code,
        name: 'Siti Delete',
        phone: phone(),
        account: { username: login, password: PASSWORD },
      });

    expect(created.status).toBe(201);
    const employeeId = created.body.data.employee.id as number;
    const accountId = created.body.data.account.id as number;

    const res = await request(app)
      .delete(`/api/employees/${employeeId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA));

    expect(res.status).toBe(200);
    expect(res.body.data.id).toBe(employeeId);
    expect(await prisma.employee.count({ where: { id: employeeId } })).toBe(0);
    expect(await prisma.user.count({ where: { id: accountId } })).toBe(0);
  }, 30_000);

  it('reports a foreign-branch employee as 404, never 403', async () => {
    const token = await adminToken();
    const foreign = await prisma.employee.create({
      data: {
        branchId: fx.branchB!,
        code: empCode('FOREIGN'),
        name: 'Siti Foreign',
        phone: phone(),
        status: 'ACTIVE',
      },
    });

    const res = await request(app)
      .delete(`/api/employees/${foreign.id}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(404);
    expect(await prisma.employee.count({ where: { id: foreign.id } })).toBe(1);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Listing a retired employee
//
// A status flip is the NORMAL way a person leaves: DELETE refuses once the login
// has history, so the row stays forever and only loses ACTIVE. The branch list
// therefore returns BOTH statuses — hiding INACTIVE rows would drop staff who
// were never removed from anything.
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/employees status visibility', () => {
  it('returns active and retired employees in the same branch list', async () => {
    const token = await adminToken();

    const created = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ code: empCode('ROSTER'), name: 'Siti Roster', phone: phone() });

    expect(created.status).toBe(201);
    const kept = created.body.data.id as number;

    const live = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ code: empCode('ROSTER2'), name: 'Siti Roster Aktif', phone: phone() });

    expect(live.status).toBe(201);
    const active = live.body.data.id as number;

    const retired = await request(app)
      .patch(`/api/employees/${kept}/status`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ status: 'INACTIVE' });

    expect(retired.status).toBe(200);
    expect(retired.body.data.status).toBe('INACTIVE');

    const list = (qs: string) =>
      request(app)
        .get(`/api/employees?limit=100${qs}`)
        .set('Authorization', `Bearer ${token}`)
        .set('X-Branch-Id', String(fx.branchA));

    // Default: BOTH statuses. The retired row is never deleted — it only loses
    // ACTIVE — so a list that filtered it out would silently drop a person the
    // branch still employs on paper.
    const byDefault = await list('');
    const defaultIds = (byDefault.body.data as Array<Record<string, any>>).map((r) => r.id);
    expect(byDefault.status).toBe(200);
    expect(defaultIds).toContain(active);
    expect(defaultIds).toContain(kept);
    expect(await prisma.employee.count({ where: { id: kept } })).toBe(1);

    // The retired row comes back carrying its real status, which is what the
    // client renders the badge from.
    const retiredRow = (byDefault.body.data as Array<Record<string, any>>).find(
      (r) => r.id === kept
    );
    expect(retiredRow?.status).toBe('INACTIVE');

    // ?status= still NARROWS to exactly one value, for a picker that must not
    // offer a retired employee.
    const onlyRetired = await list('&status=INACTIVE');
    const retiredIds = (onlyRetired.body.data as Array<Record<string, any>>).map((r) => r.id);
    expect(retiredIds).toContain(kept);
    expect(retiredIds).not.toContain(active);

    const onlyActive = await list('&status=ACTIVE');
    const activeIds = (onlyActive.body.data as Array<Record<string, any>>).map((r) => r.id);
    expect(activeIds).toContain(active);
    expect(activeIds).not.toContain(kept);

    // A status value outside the enum is ignored, not an error: the list comes
    // back unfiltered rather than 500-ing on the enum column.
    const bogus = await list('&status=FIRED');
    expect(bogus.status).toBe(200);
    const bogusIds = (bogus.body.data as Array<Record<string, any>>).map((r) => r.id);
    expect(bogusIds).toContain(kept);
    expect(bogusIds).toContain(active);

    // The legacy widener is a no-op now — it is not a documented filter, so it
    // must not resurrect the old "ACTIVE only unless widened" behaviour.
    const legacy = await list('&includeInactive=false');
    const legacyIds = (legacy.body.data as Array<Record<string, any>>).map((r) => r.id);
    expect(legacyIds).toContain(kept);

    // Detail by id never applied the status filter, and still does not: a retired
    // employee's own screen has to open.
    const detail = await request(app)
      .get(`/api/employees/${kept}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA));

    expect(detail.status).toBe(200);
    expect(detail.body.data.status).toBe('INACTIVE');
  }, 60_000);
});
