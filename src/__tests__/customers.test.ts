/**
 * Server-generated customer codes on POST /api/customers.
 *
 * WHY THIS SUITE EXISTS
 *
 * `code` is now OPTIONAL on create: when the client omits it, the server
 * mints the next free `CUST-<NNN>` for the branch — the operator at the
 * counter should never have to invent a code by hand. An EXPLICIT code is
 * still honoured exactly as before: validated (letters/digits/dashes),
 * stored upper-case, and refused with 409 when it already exists in the
 * branch.
 *
 * The generated path must survive two kasir devices creating at the same
 * instant (the P2002 retry loop in CreateCustomerUsecase), which is why the
 * assertion for "twice in the same branch" checks for two DIFFERENT codes
 * that both match the CUST-NNN pattern.
 *
 * Fixtures are private (branch, role, user) and removed in `afterAll`,
 * children before parents, so the shared live `laundry_db` is left exactly
 * as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'CustAutoCode!Passw0rd';

const email = (label: string) => `ca.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  user: number;
}

const fx: Partial<Fixtures> = {};

let token = '';

async function createCustomer(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/customers').set('Authorization', `Bearer ${token}`).send(body);
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-CA-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['customers'] as const) {
    await prisma.roleMenuGrant.create({
      data: { roleId: role.id, menu, canRead: true, canCreate: true, canUpdate: true },
    });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-CA-${RUNU}`, name: `Cust Auto Code Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Cust Auto Code Kasir',
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('kasir'), password: PASSWORD });

  expect(login.status).toBe(200);
  token = login.body.data.token as string;
}, 60_000);

afterAll(async () => {
  // Children before parents — every FK here is ON DELETE RESTRICT.
  await prisma.customer.deleteMany({ where: { branchId: fx.branch } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: fx.role } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('auto-generated customer codes', () => {
  it('creates without a code: the row comes back with CUST-<NNN> and isMember honoured', async () => {
    const res = await createCustomer({
      name: `Auto Member ${RUN}`,
      phone: '081234560001',
      isMember: true,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.code).toMatch(/^CUST-\d{3}$/);
    expect(res.body.data.isMember).toBe(true);
    expect(res.body.data.name).toBe(`Auto Member ${RUN}`);
  }, 30_000);

  it('creates without a code twice in the same branch: two rows, different sequential codes', async () => {
    const first = await createCustomer({ name: `Auto Second ${RUN}`, phone: '081234560002' });
    const second = await createCustomer({ name: `Auto Third ${RUN}`, phone: '081234560003' });

    expect(first.status).toBe(201);
    expect(second.status).toBe(201);

    const codeA = first.body.data.code as string;
    const codeB = second.body.data.code as string;

    expect(codeA).toMatch(/^CUST-\d{3}$/);
    expect(codeB).toMatch(/^CUST-\d{3}$/);
    expect(codeA).not.toBe(codeB);

    // Sequential by construction: same pattern, strictly increasing suffix.
    const seqA = Number.parseInt(codeA.slice('CUST-'.length), 10);
    const seqB = Number.parseInt(codeB.slice('CUST-'.length), 10);
    expect(seqB).toBe(seqA + 1);

    // Two distinct rows landed in the branch.
    const rows = await prisma.customer.findMany({ where: { branchId: fx.branch } });
    expect(rows.length).toBeGreaterThanOrEqual(3);
  }, 30_000);

  it('still refuses an EXPLICIT duplicate code with 409', async () => {
    const explicit = await createCustomer({
      code: `ca-dup-${RUNU}`,
      name: `Explicit One ${RUN}`,
    });
    expect(explicit.status).toBe(201);

    const duplicate = await createCustomer({
      code: `ca-dup-${RUNU}`,
      name: `Explicit Two ${RUN}`,
    });
    expect(duplicate.status).toBe(409);
  }, 30_000);

  it('stores an explicit NEW code upper-cased, verbatim', async () => {
    const res = await createCustomer({
      code: `ca-new-${RUNU}`,
      name: `Explicit New ${RUN}`,
    });

    expect(res.status).toBe(201);
    expect(res.body.data.code).toBe(`CA-NEW-${RUNU}`);
  }, 30_000);
});
