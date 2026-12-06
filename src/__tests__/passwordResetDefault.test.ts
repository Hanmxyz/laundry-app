/**
 * PUT /api/employees/:id/password with an EMPTY body — the operator's reset.
 *
 * The whole point of this door is what the operator says out loud at the
 * counter. An empty body does not mint a random string any more: the new
 * password IS the account's username, so "your password is your username" is a
 * sentence that can be repeated over the phone. Only an account with no username
 * (a row that predates the username migration) falls back to a generated value.
 *
 * The assertions below are the two halves of that promise, end to end:
 *   * `data.temporaryPassword` is EXACTLY the account's username, and
 *   * that username really is a working password on POST /api/auth/login.
 *
 * A generated value would still satisfy "non-empty", which is why the equality
 * is asserted against the username rather than merely for truthiness.
 *
 * Fixtures are private rows (branch, roles, admin, employee, login) deleted in
 * `afterAll` children-before-parents, because every FK here is ON DELETE RESTRICT.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const ADMIN_PASSWORD = 'ResetDefault!Adm1';

const username = (label: string) => `prd${label}${RUN}`.toLowerCase();
const empCode = (label: string) => `PRD-${label}-${RUNU}`;

interface Fixtures {
  branch: number;
  adminRole: number;
  kasirRole: number;
  admin: number;
  employee: number;
  cashier: number;
}

const fx: Partial<Fixtures> = {};

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

async function loginToken(user: string, password: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ username: user, password });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(ADMIN_PASSWORD, 4);

  const branch = await prisma.branch.create({
    data: { code: `BR-PRD-${RUNU}`, name: `ResetDefault Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  // The operator: `canUpdate` on employees is the grant this door checks, and it
  // is the ONLY thing that distinguishes it from the self-service door.
  const adminRole = await prisma.role.create({
    data: { name: `ROLE-PRD-ADMIN-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.adminRole = adminRole.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: adminRole.id, menu: 'employees', canRead: true, canUpdate: true },
  });

  // The cashier's role: no grant at all. It does not matter — the reset is an
  // operator action, the cashier never calls it.
  const kasirRole = await prisma.role.create({
    data: { name: `ROLE-PRD-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.kasirRole = kasirRole.id;

  fx.admin = (
    await prisma.user.create({
      data: {
        name: `ResetDefault Admin ${RUN}`,
        username: username('admin'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: adminRole.id,
        branchId: branch.id,
      },
    })
  ).id;

  const employee = await prisma.employee.create({
    data: {
      branchId: branch.id,
      code: empCode('KASIR'),
      name: `ResetDefault Kasir ${RUN}`,
      position: 'Kasir',
      status: 'ACTIVE',
    },
  });
  fx.employee = employee.id;

  // The login being reset. Its password is known here and IRRELEVANT afterwards:
  // the reset is expected to replace it with the username.
  fx.cashier = (
    await prisma.user.create({
      data: {
        name: `ResetDefault Kasir ${RUN}`,
        username: username('kasir'),
        password: await bcrypt.hash('OriginalPass1', 4),
        status: 'ACTIVE',
        roleId: kasirRole.id,
        branchId: branch.id,
        employeeId: employee.id,
      },
    })
  ).id;
}, 60_000);

afterAll(async () => {
  // Users first: `users.employee_id` and `users.branch_id` are FKs.
  await prisma.user.deleteMany({
    where: { username: { contains: RUN } },
  });
  await prisma.employee.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.roleMenuGrant.deleteMany({
    where: { roleId: { in: [fx.adminRole, fx.kasirRole].filter((id): id is number => !!id) } },
  });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: `BR-PRD-${RUNU}` } });
  await prisma.$disconnect();
}, 60_000);

describe('PUT /api/employees/:id/password with an empty body', () => {
  it('defaults the new password to the account username', async () => {
    const token = await loginToken(username('admin'), ADMIN_PASSWORD);

    const res = await request(app)
      .put(`/api/employees/${fx.employee}/password`)
      .set(auth(token))
      .set('X-Branch-Id', String(fx.branch))
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);

    // EXACTLY the username — a generated 24-char value would pass a truthiness
    // check and still break the sentence the operator is supposed to say.
    expect(res.body.data.temporaryPassword).toBe(username('kasir'));
  });

  it('makes the username a working password', async () => {
    const res = await request(app)
      .post('/api/auth/login')
      .send({ username: username('kasir'), password: username('kasir') });

    expect(res.status).toBe(200);
    expect(res.body.data.user.username).toBe(username('kasir'));
    // The password really did change: the pre-reset one is gone.
    const stale = await request(app)
      .post('/api/auth/login')
      .send({ username: username('kasir'), password: 'OriginalPass1' });
    expect(stale.status).toBe(401);
  });
});
