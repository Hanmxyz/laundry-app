/**
 * Phase 3A acceptance gate — the GLOBAL catalogue master data: units,
 * categories and services (Wave 5: products retired; accessories are now
 * category-ITEM services with tracksStock).
 *
 * Same fixture discipline as phase2a.test.ts: every row this suite creates is
 * suffixed with a per-run token and deleted again in `afterAll`, so the suite
 * neither depends on nor pollutes the seeded catalogue. It runs over real HTTP
 * against the real Express app and the real MySQL database.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Phase3A!Passw0rd';

const email = (label: string) => `p3.${label}.${RUN}@test.local`;
const svcCode = (label: string) => `P3-SVC-${label}-${RUNU}`;
const itemCode = (label: string) => `P3-ACC-${label}-${RUNU}`;
const unitCode = (label: string) => `P3U${label}${RUNU}`;
const catCode = (label: string) => `P3C${label}${RUNU}`;

interface Fixtures {
  branchA: number;
  roleBranch: number;
  roleKasir: number;
  roleSuper: number;
  userSuper: number;
  userBranchAdmin: number;
  userKasir: number;
}

const fx: Partial<Fixtures> = {};

/** Values a later test needs but that must never be printed. */
const state: { itemId?: number; serviceId?: number } = {};

async function loginToken(userEmail: string, password: string): Promise<string> {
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

  const roleSuper = await ensureRole('SUPER_ADMIN', true, 'ALL');
  fx.roleSuper = roleSuper.id;

  // A BRANCH-scoped role that DOES hold canCreate/canUpdate on the catalogue.
  // Every 403 asserted against it is therefore the `superAdminOnly` rule, not a
  // missing grant — the grant is present and still not enough.
  const roleBranch = await prisma.role.create({
    data: {
      name: `ROLE-P3-BRANCH-${RUN}`,
      isSuper: false,
      scopeType: 'BRANCH',
      isSystem: false,
    },
  });
  fx.roleBranch = roleBranch.id;

  for (const menu of ['services', 'units', 'categories'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: roleBranch.id,
        menu,
        canRead: true,
        canCreate: true,
        canUpdate: true,
      },
    });
  }

  // A cashier: read-only on the catalogue, exactly like the RBAC matrix.
  const roleKasir = await prisma.role.create({
    data: { name: `ROLE-P3-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleKasir = roleKasir.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: roleKasir.id, menu: 'services', canRead: true },
  });

  const branchA = await prisma.branch.create({
    data: { code: `BR-P3-${RUNU}`, name: `Phase3A Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `Phase3A ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.userSuper = (await mkUser('super', roleSuper.id, null)).id;
  fx.userBranchAdmin = (await mkUser('branchadmin', roleBranch.id, branchA.id)).id;
  fx.userKasir = (await mkUser('kasir', roleKasir.id, branchA.id)).id;
}, 60_000);

afterAll(async () => {
  // Catalogue rows this suite created, then the identity fixtures.
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.unit.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.category.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleBranch, fx.roleKasir].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Services — central price list
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/services', () => {
  it('lets the superadmin create a service and serializes price as a string', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: svcCode('A'),
        name: 'Phase3A Service A',
        unitType: 'KG',
        category: 'FULL_SERVICE',
        price: 7500,
        description: 'Created by the Phase 3A suite',
      });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.service.code).toBe(svcCode('A'));
    expect(res.body.data.service.unitType).toBe('KG');
    expect(res.body.data.service.category).toBe('FULL_SERVICE');
    expect(res.body.data.service.isActive).toBe(true);
    // DECIMAL(14,2) travels as a STRING, never as a float.
    expect(typeof res.body.data.service.price).toBe('string');
    expect(Number(res.body.data.service.price)).toBe(7500);

    state.serviceId = res.body.data.service.id as number;
  }, 30_000);

  it('returns 409 for a duplicate service code, naming the code', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: svcCode('A').toLowerCase(),
        name: 'Duplicate service code',
        unitType: 'KG',
        category: 'SELF_SERVICE',
        price: 5000,
      });

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('CONFLICT');
    expect(res.body.error.message).toContain(svcCode('A'));

    // The lower-case attempt normalized onto the existing row, so no second row.
    expect(await prisma.service.count({ where: { code: svcCode('A') } })).toBe(1);
  }, 30_000);

  it('accepts a price of 0 and refuses a negative price (400)', async () => {
    const token = await loginToken(email('super'), PASSWORD);
    const before = await prisma.service.count({ where: { code: { contains: RUNU } } });

    // 0 is a legitimate price — a free/complimentary line. The old rule refused
    // it, which made a bundled item impossible to register.
    const free = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: svcCode('P0'),
        name: 'Free price 0',
        unitType: 'KG',
        category: 'SELF_SERVICE',
        price: 0,
      });

    expect(free.status).toBe(201);
    expect(Number(free.body.data.service.price)).toBe(0);

    // A NEGATIVE price is still a bug, and it writes no row.
    const negative = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: svcCode('PNEG'),
        name: 'Bad price -1000',
        unitType: 'KG',
        category: 'SELF_SERVICE',
        price: -1000,
      });

    expect(negative.status).toBe(400);
    expect(negative.body.error.code).toBe('VALIDATION_ERROR');

    // Exactly one row was added: the free one.
    expect(await prisma.service.count({ where: { code: { contains: RUNU } } })).toBe(before + 1);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Item services — stock-tracked accessories (Wave 5; products retired)
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/services (category ITEM, tracksStock)', () => {
  it('creates a stock-tracked item service with a minStock threshold (tracking is DERIVED)', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    // No `tracksStock` key: it is DERIVED from category (ITEM = tracked).
    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: itemCode('OK'),
        name: 'Phase3A Sabun',
        unitType: 'SASET',
        category: 'ITEM',
        price: 1000,
        minStock: 10,
      });

    expect(res.status).toBe(201);
    expect(res.body.data.service.code).toBe(itemCode('OK'));
    expect(res.body.data.service.category).toBe('ITEM');
    // ITEM is ALWAYS tracked now — one source of truth (the category).
    expect(res.body.data.service.tracksStock).toBe(true);
    expect(res.body.data.service.minStock).toBe(10);
    expect(typeof res.body.data.service.price).toBe('string');
    expect(Number(res.body.data.service.price)).toBe(1000);

    state.itemId = res.body.data.service.id as number;
  }, 30_000);

  it('refuses an explicit tracksStock key with 400 (the flag is derived, not accepted)', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    // Even `tracksStock: true` on a correctly-categorised ITEM is refused:
    // accepting the key at all would be a second source of truth.
    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: itemCode('KEY'),
        name: 'Phase3A Explicit Flag',
        unitType: 'SASET',
        category: 'ITEM',
        price: 1000,
        tracksStock: true,
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/tracksStock/);

    expect(await prisma.service.count({ where: { code: itemCode('KEY') } })).toBe(0);
  }, 30_000);

  it('refuses tracksStock=true on a non-ITEM service (400) and creates NO row', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: itemCode('BAD'),
        name: 'KG With Stock',
        unitType: 'KG',
        category: 'FULL_SERVICE',
        price: 7000,
        tracksStock: true,
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');

    // PROOF nothing was written.
    expect(await prisma.service.count({ where: { code: itemCode('BAD') } })).toBe(0);
  }, 30_000);

  it('refuses minStock without tracksStock on update and leaves the row untouched', async () => {
    const token = await loginToken(email('super'), PASSWORD);
    const id = state.itemId as number;

    const res = await request(app)
      .put(`/api/services/${id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ tracksStock: false, minStock: 99 });

    // 400 either way: `tracksStock` is not accepted at all, and minStock on a
    // non-ITEM category would be refused regardless.
    expect(res.status).toBe(400);

    const stored = await prisma.service.findUnique({
      where: { id },
      select: { tracksStock: true, minStock: true, name: true },
    });
    expect(stored?.tracksStock).toBe(true);
    expect(stored?.minStock).toBe(10);
    expect(stored?.name).toBe('Phase3A Sabun');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Authorization — branch roles read, only the central office writes
// ────────────────────────────────────────────────────────────────────────────
describe('catalogue authorization', () => {
  it('lets a BRANCH admin read /api/services', async () => {
    const token = await loginToken(email('branchadmin'), PASSWORD);

    const services = await request(app)
      .get('/api/services')
      .set('Authorization', `Bearer ${token}`);
    expect(services.status).toBe(200);
    expect(Array.isArray(services.body.data)).toBe(true);
  }, 30_000);

  it('refuses a BRANCH admin writing a GLOBAL service: scope rule, not a missing grant', async () => {
    const token = await loginToken(email('branchadmin'), PASSWORD);

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: svcCode('DENIED'),
        name: 'Branch Attempt',
        unitType: 'KG',
        category: 'SELF_SERVICE',
        price: 5000,
        // Phase 3C: a client-supplied branchId is IGNORED server-side — the
        // branch role writes branch-scoped rows, never GLOBAL ones. Sending
        // branchId: null here must therefore NOT be honoured as global.
        branchId: null,
      });

    // Phase 3C: the branch admin CAN now create — but only a BRANCH-owned
    // row. The service below was smuggled in as global (branchId null in the
    // body), so the server must have forced the branch onto it instead.
    expect(res.status).toBe(201);
    expect(res.body.data.service.branchId).toBe(fx.branchA);
    // No GLOBAL row was created.
    expect(
      await prisma.service.count({ where: { code: svcCode('DENIED'), branchId: null } })
    ).toBe(0);
  }, 30_000);

  it('refuses a BRANCH admin creating an item service', async () => {
    const token = await loginToken(email('branchadmin'), PASSWORD);

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: itemCode('DENIED'),
        name: 'Branch Item',
        unitType: 'SASET',
        category: 'ITEM',
        price: 1000,
      });

    // Phase 3C: same rule — the branch admin may file an ITEM service, but it
    // lands as a BRANCH-OWNED row (branch_id forced), never in the global
    // catalogue.
    expect(res.status).toBe(201);
    expect(res.body.data.service.branchId).toBe(fx.branchA);
    expect(
      await prisma.service.count({ where: { code: itemCode('DENIED'), branchId: null } })
    ).toBe(0);
  }, 30_000);

  it('lets a KASIR read /api/services but refuses the write', async () => {
    const token = await loginToken(email('kasir'), PASSWORD);

    const read = await request(app)
      .get('/api/services')
      .set('Authorization', `Bearer ${token}`);
    expect(read.status).toBe(200);

    const write = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: svcCode('KASIR'),
        name: 'Kasir Attempt',
        unitType: 'KG',
        category: 'SELF_SERVICE',
        price: 5000,
      });

    expect(write.status).toBe(403);
    expect(write.body.error.message).toContain('canCreate');
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. Status flip hides the row; DELETE archives instead of removing
// ────────────────────────────────────────────────────────────────────────────
describe('PATCH /api/services/:id/status', () => {
  it('hides an INACTIVE service from the default list and shows it with ?isActive=false', async () => {
    const token = await loginToken(email('super'), PASSWORD);
    const id = state.itemId as number;
    const code = itemCode('OK');

    // Visible while ACTIVE.
    const active = await request(app)
      .get(`/api/services?code=${code}`)
      .set('Authorization', `Bearer ${token}`);
    expect(active.status).toBe(200);
    expect(active.body.meta.total).toBe(1);

    const flip = await request(app)
      .patch(`/api/services/${id}/status`)
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'INACTIVE' });
    expect(flip.status).toBe(200);
    expect(flip.body.data.isActive).toBe(false);

    const hidden = await request(app)
      .get(`/api/services?code=${code}`)
      .set('Authorization', `Bearer ${token}`);
    expect(hidden.status).toBe(200);
    expect(hidden.body.meta.total).toBe(0);

    const revealed = await request(app)
      .get(`/api/services?code=${code}&isActive=false`)
      .set('Authorization', `Bearer ${token}`);
    expect(revealed.status).toBe(200);
    expect(revealed.body.meta.total).toBe(1);
    expect(revealed.body.data[0].isActive).toBe(false);

    // Deactivation, never deletion: the row is still there.
    expect(await prisma.service.count({ where: { id } })).toBe(1);
  }, 30_000);

  it('archives on DELETE and keeps the row', async () => {
    const token = await loginToken(email('super'), PASSWORD);
    const id = state.serviceId as number;

    const res = await request(app)
      .delete(`/api/services/${id}`)
      .set('Authorization', `Bearer ${token}`);

    // Archive is the delete path: the client is told the service is gone.
    expect(res.status).toBe(200);
    expect(res.body.data.service.status).toBe('ARCHIVED');

    // The row itself survives, because nota lines, price history and stock
    // movements all point at it through ON DELETE RESTRICT keys.
    const stored = await prisma.service.findUnique({ where: { id } });
    expect(stored).not.toBeNull();
    expect(stored?.archivedAt).not.toBeNull();
    expect(await prisma.service.count({ where: { id } })).toBe(1);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 5. Units and categories — the lookup lists
// ────────────────────────────────────────────────────────────────────────────
describe('units and categories', () => {
  it('creates a unit, rejects a duplicate code and lists it', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const created = await request(app)
      .post('/api/units')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: unitCode('A'), name: 'Phase3A Unit' });
    expect(created.status).toBe(201);
    expect(created.body.data.code).toBe(unitCode('A'));

    const duplicate = await request(app)
      .post('/api/units')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: unitCode('A'), name: 'Duplicate Unit' });
    expect(duplicate.status).toBe(409);

    const list = await request(app)
      .get(`/api/units?code=${unitCode('A')}`)
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect(list.body.meta.total).toBe(1);
  }, 30_000);

  it('creates a category and lists it', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const created = await request(app)
      .post('/api/categories')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: catCode('A'), name: 'Phase3A Category', description: 'Fixture category' });
    expect(created.status).toBe(201);

    const list = await request(app)
      .get('/api/categories')
      .set('Authorization', `Bearer ${token}`);
    expect(list.status).toBe(200);
    expect((list.body.data as { code: string }[]).map((row) => row.code)).toContain(catCode('A'));
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 6. Path parameters
// ────────────────────────────────────────────────────────────────────────────
describe('non-numeric :id', () => {
  it('returns 400 instead of a Prisma crash', async () => {
    const token = await loginToken(email('super'), PASSWORD);

    const put = await request(app)
      .put('/api/services/not-a-number')
      .set('Authorization', `Bearer ${token}`)
      .send({ name: 'Whatever' });
    expect(put.status).toBe(400);
    expect(put.body.error.code).toBe('VALIDATION_ERROR');

    const patch = await request(app)
      .patch('/api/services/12abc/status')
      .set('Authorization', `Bearer ${token}`)
      .send({ status: 'INACTIVE' });
    expect(patch.status).toBe(400);
  }, 30_000);
});
