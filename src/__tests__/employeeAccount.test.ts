/**
 * Employee + login account: the OPT-IN link between `employees` and `users`.
 *
 * `users.employee_id` has existed in the schema since Phase 3B but no code path
 * ever set it — every account was standalone. This suite covers the two doors
 * that now write it:
 *
 *   1. POST /api/employees with an `account` block — employee AND user in ONE
 *      transaction (mirroring `branchRepository.createWithAdmin`), and
 *   2. POST /api/users with `employeeId` — bind a new account to an existing
 *      payroll row.
 *
 * The interesting assertions are not the happy paths but the failure ones:
 *   * a duplicate email must roll the EMPLOYEE row back too (no orphan payroll
 *     row for a person who cannot log in);
 *   * a BRANCH-scoped admin must not be able to mint a super login through the
 *     employee endpoint (the guard lives in the domain layer, not the router);
 *   * a foreign-branch `employeeId` must be a 404, never a 403;
 *   * omitting `account` must still produce the legacy bare-employee 201 body,
 *     because the Android client already ships against it.
 *
 * Fixture discipline matches phase3b.test.ts: every row carries a per-run token
 * and is deleted in `afterAll`. Real HTTP, real Express app, real MySQL.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'EmpAcct!Passw0rd';

const email = (label: string) => `ea.${label}.${RUN}@test.local`;
/** The LOGIN identity. No '@', so the login endpoint can tell it from an email. */
const uname = (label: string) => `ea${label}${RUN}`.toLowerCase();
const empCode = (label: string) => `EA-${label}-${RUNU}`;

/**
 * `users.phone` is UNIQUE, so every fixture employee gets its own number —
 * otherwise the second provision would 409 on the phone instead of exercising
 * what the test is about.
 */
let phoneSeq = 0;
const phone = () => `0812${String(30_000_000 + ++phoneSeq).padStart(8, '0')}`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleSuper: number;
  roleBranch: number;
  roleKasir: number;
  userSuper: number;
  userAdminA: number;
}

const fx: Partial<Fixtures> = {};

/** Values a later test needs; the temporary password is never logged. */
const state: {
  combinedUsername?: string;
  combinedEmployeeId?: number;
  generatedUsername?: string;
  generatedPassword?: string;
} = {};

async function loginToken(userEmail: string, password = PASSWORD): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password });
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
  // The seeder owns this role; upsert-with-empty-update leaves a seeded one alone
  // and makes the suite self-sufficient on a database that has not been seeded.
  fx.roleKasir = (await ensureRole('KASIR', false, 'BRANCH')).id;

  // A BRANCH role holding `employees` + `users` create rights, so a branch admin
  // can exercise BOTH doors in this suite.
  const roleBranch = await prisma.role.create({
    data: { name: `ROLE-EA-BRANCH-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleBranch = roleBranch.id;

  for (const menu of ['employees', 'users'] as const) {
    await prisma.roleMenuGrant.create({
      data: { roleId: roleBranch.id, menu, canRead: true, canCreate: true, canUpdate: true },
    });
  }

  const branchA = await prisma.branch.create({
    data: { code: `BR-EA-A-${RUNU}`, name: `EmpAcct Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-EA-B-${RUNU}`, name: `EmpAcct Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `EmpAcct ${label}`,
        username: uname(label),
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.userSuper = (await mkUser('super', fx.roleSuper, null)).id;
  fx.userAdminA = (await mkUser('admina', roleBranch.id, branchA.id)).id;
}, 60_000);

afterAll(async () => {
  // Users first: `users.branch_id` is an FK onto branches.
  //
  // Match on BOTH identities. A counter-provisioned account has `email: null`,
  // so an email-only cleanup leaks rows — and because the fixture phones are
  // deterministic, a leaked row makes the NEXT run fail with a 409 on
  // `users.phone`.
  await prisma.user.deleteMany({
    where: { OR: [{ email: { contains: RUN } }, { username: { contains: RUN } }] },
  });
  await prisma.employee.deleteMany({ where: { code: { contains: RUNU } } });

  const roleIds = [fx.roleBranch].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. The combined path: employee + account in one request
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/employees with an account block', () => {
  it('creates the employee AND its login, linked by users.employee_id', async () => {
    const token = await loginToken(email('super'));
    const code = empCode('COMBO');
    const login = uname('combo');

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({
        code,
        name: 'Rina Combo',
        phone: phone(),
        position: 'Kasir',
        // No roleId on purpose: the server must resolve the seeder-owned KASIR
        // role by NAME, so a client never hardcodes a per-installation id.
        account: { username: login, password: 'ComboPass123' },
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);

    const { employee, account } = res.body.data as {
      employee: Record<string, unknown>;
      account: Record<string, unknown>;
      temporaryPassword?: string;
    };

    expect(employee.branchId).toBe(fx.branchA);
    expect(employee.code).toBe(code);
    expect(account.employeeId).toBe(employee.id);
    expect(account.branchId).toBe(employee.branchId);
    expect(account.username).toBe(login);
    // Email is optional on this door: a cashier provisioned at the counter has none.
    expect(account.email).toBeNull();
    expect((account.role as { name: string }).name).toBe('KASIR');
    // A SUPPLIED password is never echoed back.
    expect(res.body.data.temporaryPassword).toBeUndefined();
    // The projection must not leak auth material.
    expect(account.password).toBeUndefined();
    expect(account.refreshToken).toBeUndefined();

    const row = await prisma.employee.findUnique({ where: { id: employee.id as number } });
    expect(row).not.toBeNull();
    const linked = await prisma.user.findUnique({ where: { employeeId: employee.id as number } });
    expect(linked?.id).toBe(account.id);

    state.combinedUsername = login;
    state.combinedEmployeeId = employee.id as number;
  }, 30_000);

  it('generates a temporary password when none is supplied, and it authenticates', async () => {
    // A BRANCH-scoped admin, not the super user: the guard that matters here is
    // that a branch caller may provision its own staff without touching a super role.
    const token = await loginToken(email('admina'));
    const login = uname('gen');

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: empCode('GEN'),
        name: 'Rina Generated',
        phone: phone(),
        position: 'Kasir',
        account: { username: login, roleId: fx.roleKasir },
      });

    expect(res.status).toBe(201);
    expect(typeof res.body.data.temporaryPassword).toBe('string');
    expect((res.body.data.temporaryPassword as string).length).toBeGreaterThanOrEqual(8);
    expect(res.body.data.account.branchId).toBe(fx.branchA);

    // The returned password must actually work — a "generated" secret that cannot
    // log in is worse than no provisioning at all.
    const auth = await request(app)
      .post('/api/auth/login')
      .send({ username: login, password: res.body.data.temporaryPassword });

    expect(auth.status).toBe(200);
    expect(typeof auth.body.data.token).toBe('string');

    state.generatedUsername = login;
    state.generatedPassword = res.body.data.temporaryPassword as string;
  }, 30_000);

  it('rolls the employee row back when the account username is already taken — 409, nothing left behind', async () => {
    const token = await loginToken(email('super'));
    const code = empCode('DUP');
    const before = await prisma.employee.count({ where: { code } });

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({
        code,
        name: 'Rina Duplicate',
        phone: phone(),
        // Same LOGIN as the account created above.
        account: { username: state.combinedUsername!, password: 'ComboPass123' },
      });

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);

    // THE ROLLBACK PROOF: the employee insert happened first inside the
    // transaction and was undone with it.
    const after = await prisma.employee.count({ where: { code } });
    expect(after).toBe(before);
    expect(after).toBe(0);
  }, 30_000);

  it('refuses a super role from a BRANCH-scoped admin — 403, nothing created', async () => {
    const token = await loginToken(email('admina'));
    const code = empCode('ESCALATE');
    const login = uname('escalate');

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code,
        name: 'Rina Escalate',
        phone: phone(),
        account: { username: login, password: 'ComboPass123', roleId: fx.roleSuper },
      });

    expect(res.status).toBe(403);
    expect(res.body.success).toBe(false);

    expect(await prisma.employee.count({ where: { code } })).toBe(0);
    expect(await prisma.user.count({ where: { username: login } })).toBe(0);
  }, 30_000);

  it('still returns the legacy bare-employee body when no account is sent', async () => {
    const token = await loginToken(email('super'));
    const code = empCode('LEGACY');

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({ code, name: 'Rina Legacy', phone: phone(), position: 'Operator' });

    expect(res.status).toBe(201);
    // Byte-compatible with the pre-account contract: the employee row IS `data`.
    expect(res.body.data.id).toBeTypeOf('number');
    expect(res.body.data.code).toBe(code);
    expect(res.body.data.branchId).toBe(fx.branchA);
    expect(res.body.data).not.toHaveProperty('employee');
    expect(res.body.data).not.toHaveProperty('account');
    expect(res.body.data).not.toHaveProperty('temporaryPassword');

    // And, by definition of the legacy path, no login was created for it.
    expect(await prisma.user.count({ where: { employeeId: res.body.data.id as number } })).toBe(0);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. The other door: POST /api/users with employeeId
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/users with employeeId', () => {
  it('binds a new account to an existing employee and inherits its branch', async () => {
    const token = await loginToken(email('super'));
    const code = empCode('LINK');
    const login = uname('link');

    const employee = await prisma.employee.create({
      data: { branchId: fx.branchA!, code, name: 'Rina Link', phone: phone(), status: 'ACTIVE' },
    });

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Rina Link',
        username: login,
        email: email('link'),
        roleId: fx.roleBranch,
        // `branchId` deliberately omitted: it must default to the employee's.
        employeeId: employee.id,
      });

    expect(res.status).toBe(201);
    expect(res.body.data.user.employeeId).toBe(employee.id);
    expect(res.body.data.user.branchId).toBe(fx.branchA);
    expect(typeof res.body.data.temporaryPassword).toBe('string');

    const row = await prisma.user.findUnique({ where: { id: res.body.data.user.id as number } });
    expect(row?.employeeId).toBe(employee.id);
  }, 30_000);

  it('refuses a second account for the same employee — 409, not a 500 on the UNIQUE index', async () => {
    const token = await loginToken(email('super'));
    const employeeId = state.combinedEmployeeId!; // already linked in test 1

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Rina Second Login',
        username: uname('second'),
        email: email('second'),
        roleId: fx.roleBranch,
        employeeId,
      });

    expect(res.status).toBe(409);
    expect(res.body.success).toBe(false);
    expect(await prisma.user.count({ where: { employeeId } })).toBe(1);
  }, 30_000);

  it('reports a foreign-branch employee as 404, never 403', async () => {
    // The caller is pinned to branch A; the employee lives in branch B.
    const token = await loginToken(email('admina'));
    const code = empCode('FOREIGN');
    const login = uname('foreign');

    const foreign = await prisma.employee.create({
      data: { branchId: fx.branchB!, code, name: 'Rina Foreign', phone: phone(), status: 'ACTIVE' },
    });

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Rina Foreign', username: login, roleId: fx.roleBranch, employeeId: foreign.id });

    // 404, not 403: a 403 would confirm the id exists in another tenant.
    expect(res.status).toBe(404);
    expect(await prisma.user.count({ where: { username: login } })).toBe(0);
    expect(await prisma.user.count({ where: { employeeId: foreign.id } })).toBe(0);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. The derived account link on employee READS
//
// `EmployeeRecord` gained hasAccount / accountId / accountEmail, read from
// `users.employee_id` — there is no column and no Prisma relation. These cases
// exist because the Android list has to render "sudah punya akun" without a
// second call per row, and because a field that is present on GET /:id but
// missing from the list (or vice versa) is the classic way a derived value
// drifts out of a contract.
// ────────────────────────────────────────────────────────────────────────────
describe('employee reads carry the derived account link', () => {
  /** Branch-A employee WITH a login, and one WITHOUT — the two shapes the list must tell apart. */
  const link: { withAccountId?: number; withoutAccountId?: number; accountUsername?: string } = {};

  beforeAll(async () => {
    const token = await loginToken(email('super'));
    const login = uname('readlink');

    const provisioned = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA))
      .send({
        code: empCode('READLINK'),
        name: 'Rina Readlink',
        phone: phone(),
        position: 'Kasir',
        account: { username: login, password: 'ComboPass123' },
      });

    expect(provisioned.status).toBe(201);
    link.withAccountId = provisioned.body.data.employee.id as number;
    link.accountUsername = login;

    const bare = await prisma.employee.create({
      data: {
        branchId: fx.branchA!,
        code: empCode('READBARE'),
        name: 'Rina Readbare',
        phone: phone(),
        status: 'ACTIVE',
      },
    });
    link.withoutAccountId = bare.id;
  }, 60_000);

  it('GET /api/employees marks the linked employee and leaves the bare one null', async () => {
    const token = await loginToken(email('super'));

    // `limit=100` so both fixtures land on the same page: the point of the case
    // is the BATCHED merge (one extra query for the page), not a single lookup.
    const res = await request(app)
      .get('/api/employees?limit=100')
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA));

    expect(res.status).toBe(200);

    const rows = res.body.data as Array<Record<string, unknown>>;
    const linked = rows.find((r) => r.id === link.withAccountId);
    const bare = rows.find((r) => r.id === link.withoutAccountId);

    expect(linked).toBeDefined();
    expect(bare).toBeDefined();

    expect(linked!.hasAccount).toBe(true);
    expect(typeof linked!.accountId).toBe('number');
    expect(linked!.accountUsername).toBe(link.accountUsername);
    expect(linked!.accountEmail).toBeNull();

    expect(bare!.hasAccount).toBe(false);
    expect(bare!.accountId).toBeNull();
    expect(bare!.accountUsername).toBeNull();
    expect(bare!.accountEmail).toBeNull();

    // The link must point at the REAL users row, not at a copy of the email.
    const account = await prisma.user.findUnique({
      where: { employeeId: link.withAccountId as number },
    });
    expect(linked!.accountId).toBe(account!.id);
  }, 30_000);

  it('GET /api/employees/:id carries the same three fields', async () => {
    const token = await loginToken(email('super'));

    const linked = await request(app)
      .get(`/api/employees/${link.withAccountId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA));

    expect(linked.status).toBe(200);
    expect(linked.body.data.hasAccount).toBe(true);
    expect(linked.body.data.accountUsername).toBe(link.accountUsername);
    expect(linked.body.data.accountEmail).toBeNull();
    expect(typeof linked.body.data.accountId).toBe('number');

    const bare = await request(app)
      .get(`/api/employees/${link.withoutAccountId}`)
      .set('Authorization', `Bearer ${token}`)
      .set('X-Branch-Id', String(fx.branchA));

    expect(bare.status).toBe(200);
    expect(bare.body.data.hasAccount).toBe(false);
    expect(bare.body.data.accountId).toBeNull();
    expect(bare.body.data.accountUsername).toBeNull();
    expect(bare.body.data.accountEmail).toBeNull();
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. The employee is the source of truth for name/phone
//
// Two doors provision a login: POST /api/employees { account } copies name and
// phone FROM the payroll row, and POST /api/users { employeeId } must answer to
// the SAME rule. Before this, the second door took them from the request body,
// so one person could hold two names depending on which screen was used.
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/users: the linked employee owns name and phone', () => {
  it('inherits both when the client omits them', async () => {
    const token = await loginToken(email('super'));
    const login = uname('inherit');
    const employeePhone = phone();

    const employee = await prisma.employee.create({
      data: {
        branchId: fx.branchA!,
        code: empCode('INHERIT'),
        name: 'Rina Inherit',
        phone: employeePhone,
        status: 'ACTIVE',
      },
    });

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({ username: login, roleId: fx.roleBranch, employeeId: employee.id });

    expect(res.status).toBe(201);
    expect(res.body.data.user.name).toBe('Rina Inherit');
    expect(res.body.data.user.phone).toBe(employeePhone);
    expect(res.body.data.user.employeeId).toBe(employee.id);

    const row = await prisma.user.findUnique({ where: { employeeId: employee.id } });
    expect(row?.name).toBe('Rina Inherit');
    expect(row?.phone).toBe(employeePhone);
  }, 30_000);

  it('refuses a DIFFERENT name with a 400 naming both values, and creates no row', async () => {
    const token = await loginToken(email('super'));
    const login = uname('mismatch');

    const employee = await prisma.employee.create({
      data: {
        branchId: fx.branchA!,
        code: empCode('MISMATCH'),
        name: 'Rina Payroll',
        phone: phone(),
        status: 'ACTIVE',
      },
    });

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      .send({
        name: 'Rina Ketikan',
        username: login,
        roleId: fx.roleBranch,
        employeeId: employee.id,
      });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    // Both values are in the message: a 400 that only says "mismatch" leaves the
    // operator guessing which side is wrong.
    expect(res.body.error.message).toContain('Rina Payroll');
    expect(res.body.error.message).toContain('Rina Ketikan');

    // Nothing written — the account was never created for either name.
    expect(await prisma.user.count({ where: { username: login } })).toBe(0);
    expect(await prisma.user.count({ where: { employeeId: employee.id } })).toBe(0);
  }, 30_000);

  it('requires a name when no employeeId is supplied — 400, not a 500', async () => {
    const token = await loginToken(email('super'));
    const login = uname('noname');

    const res = await request(app)
      .post('/api/users')
      .set('Authorization', `Bearer ${token}`)
      // No name and no employeeId: the schema lets it through so the usecase can
      // answer with a message that says what is missing.
      .send({ username: login, roleId: fx.roleBranch });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.message).toContain('name is required when employeeId is not supplied');
    expect(await prisma.user.count({ where: { username: login } })).toBe(0);
  }, 30_000);
});
