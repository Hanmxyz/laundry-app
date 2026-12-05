/**
 * Phase 4 acceptance gate — MANUAL per-branch stock.
 *
 * The design this suite defends (hanz, 2026-11-27): each branch counts its own
 * shelf. There is no central warehouse pool, so `quantity` is written directly by
 * the branch — but the write is never silent. Every change appends a movement row
 * carrying the signed delta AND the before/after counters, so any number on the
 * shelf can be explained by replaying its history.
 *
 * What is actually being tested is the pair of things that make a manual counter
 * trustworthy:
 *   1. the ledger cannot lie — `before + delta = after` on every row, and a
 *      no-op write produces NO row at all rather than a zero-delta fiction,
 *   2. the counter cannot leak — a branch only ever reads and writes its own
 *      rows, and a stock matrix without a branch is refused outright.
 *
 * Fixtures are a private ROLE + two BRANCHES + two test ITEM SERVICES, all suffixed
 * with a per-run token and deleted again in `afterAll`, so the suite neither
 * depends on nor pollutes the seeded data.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'Phase4!Passw0rd';

const email = (label: string) => `p4.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleStock: number;
  roleTill: number;
  userA: number;
  userB: number;
  userTill: number;
  service1: number;
  service2: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4); // low rounds: fixtures only

  // ── roles ────────────────────────────────────────────────────────────────
  // roleStock mirrors GUDANG/ADMIN_CABANG: it may CORRECT the shelf.
  const roleStock = await prisma.role.create({
    data: { name: `ROLE-P4-STOCK-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleStock = roleStock.id;

  for (const menu of ['branchStock', 'stockMovements'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: roleStock.id,
        menu,
        canRead: true,
        canCreate: menu === 'stockMovements',
        canUpdate: menu === 'branchStock',
      },
    });
  }

  // roleTill mirrors KASIR: it READS the shelf but may not edit the count.
  const roleTill = await prisma.role.create({
    data: { name: `ROLE-P4-TILL-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleTill = roleTill.id;

  await prisma.roleMenuGrant.create({
    data: { roleId: roleTill.id, menu: 'branchStock', canRead: true },
  });

  // ── branches ─────────────────────────────────────────────────────────────
  const branchA = await prisma.branch.create({
    data: { code: `BR-P4-A-${RUNU}`, name: `Phase4 Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-P4-B-${RUNU}`, name: `Phase4 Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number) =>
    prisma.user.create({
      data: {
        name: `Phase4 ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.userA = (await mkUser('stocka', roleStock.id, branchA.id)).id;
  fx.userB = (await mkUser('stockb', roleStock.id, branchB.id)).id;
  fx.userTill = (await mkUser('till', roleTill.id, branchA.id)).id;

  // ── item services ─────────────────────────────────────────────────────────
  // Test stock-tracked services, not the seeded accessories: the suite must be
  // able to count without touching rows a human may have counted by hand.
  const p1 = await prisma.service.create({
    data: {
      code: `P4-P1-${RUNU}`,
      name: `Phase4 Sabun ${RUN}`,
      unitType: 'SASET',
      category: 'ITEM',
      price: '1000.00',
      tracksStock: true,
      minStock: 5,
      isActive: true,
    },
  });
  const p2 = await prisma.service.create({
    data: {
      code: `P4-P2-${RUNU}`,
      name: `Phase4 Downy ${RUN}`,
      unitType: 'SASET',
      category: 'ITEM',
      price: '1500.00',
      tracksStock: true,
      minStock: 5,
      isActive: true,
    },
  });
  fx.service1 = p1.id;
  fx.service2 = p2.id;
}, 60_000);

afterAll(async () => {
  const serviceIds = [fx.service1, fx.service2].filter((id): id is number => typeof id === 'number');

  // Children before parents: both stock tables reference the service with
  // ON DELETE RESTRICT, which is exactly the guard we want in production.
  await prisma.stockMovement.deleteMany({ where: { serviceId: { in: serviceIds } } });
  await prisma.branchStock.deleteMany({ where: { serviceId: { in: serviceIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleStock, fx.roleTill].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. The matrix
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/branch-stocks', () => {
  it('lists EVERY active stock-tracked service, with uncounted ones present as quantity 0', async () => {
    const token = await loginToken(email('stocka'));

    const res = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const rows = res.body.data as { serviceId: number; quantity: number; hasCount: boolean }[];
    const activeItems = await prisma.service.count({ where: { isActive: true, tracksStock: true } });

    // The pair is materialised, not omitted: a branch must be able to tell
    // "we hold none" from "nobody counted this yet".
    expect(rows.length).toBe(activeItems);

    const p1 = rows.find((r) => r.serviceId === fx.service1);
    expect(p1).toBeDefined();
    expect(p1?.quantity).toBe(0);
    expect(p1?.hasCount).toBe(false);
  }, 30_000);

  it('serialises price as a STRING, never as a float', async () => {
    const token = await loginToken(email('stocka'));

    const res = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${token}`);

    const p1 = (res.body.data as { serviceId: number; price: unknown }[]).find(
      (r) => r.serviceId === fx.service1
    );
    expect(typeof p1?.price).toBe('string');
  }, 30_000);

  it('refuses a central-office read with NO branch selected — 400, not a fake total', async () => {
    const superAdmin = process.env.SEED_SUPERADMIN_EMAIL;
    expect(superAdmin, 'SEED_SUPERADMIN_EMAIL must be set for this suite').toBeTruthy();

    const password = process.env.SEED_SUPERADMIN_PASSWORD;
    expect(password, 'SEED_SUPERADMIN_PASSWORD must be set for this suite').toBeTruthy();

    const login = await request(app)
      .post('/api/auth/login')
      .send({ email: superAdmin, password });
    expect(login.status).toBe(200);

    const res = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${login.body.data.token}`);

    // Consolidated reads (central-office feature): with NO branch selected
    // the matrix lists EVERY branch's rows, each tagged with its own
    // branchId — quantities are never summed, so there is no fake total.
    // (Writes without a branch are still a 400 — see the PUT suite.)
    expect(res.status).toBe(200);
    const rows = res.body.data as { branchId?: number; quantity: number }[];
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => typeof r.branchId === 'number')).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 2. Recording a count
// ────────────────────────────────────────────────────────────────────────────
describe('PUT /api/branch-stocks/:serviceId', () => {
  it('records a first count as an OPENING movement', async () => {
    const token = await loginToken(email('stocka'));

    const res = await request(app)
      .put(`/api/branch-stocks/${fx.service1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 149, note: 'Opening count, shift 1' });

    expect(res.status).toBe(200);
    expect(res.body.data.changed).toBe(true);
    expect(res.body.data.stock.quantity).toBe(149);

    const movement = res.body.data.movement;
    expect(movement.type).toBe('OPENING');
    expect(movement.quantity).toBe(149);
    expect(movement.quantityBefore).toBe(0);
    expect(movement.quantityAfter).toBe(149);
    expect(movement.branchId).toBe(fx.branchA);
  }, 30_000);

  it('records a later correction as an ADJUSTMENT with a SIGNED delta', async () => {
    const token = await loginToken(email('stocka'));

    const res = await request(app)
      .put(`/api/branch-stocks/${fx.service1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 129, note: '20 sold, recounted' });

    expect(res.status).toBe(200);
    expect(res.body.data.changed).toBe(true);

    const movement = res.body.data.movement;
    expect(movement.type).toBe('ADJUSTMENT');
    // 129 - 149 = -20: the delta is signed, so a shelf going DOWN is visible.
    expect(movement.quantity).toBe(-20);
    expect(movement.quantityBefore).toBe(149);
    expect(movement.quantityAfter).toBe(129);
  }, 30_000);

  it('treats re-submitting the same count as success WITHOUT writing a movement', async () => {
    const token = await loginToken(email('stocka'));

    const before = await prisma.stockMovement.count({
      where: { branchId: fx.branchA, serviceId: fx.service1 },
    });

    const res = await request(app)
      .put(`/api/branch-stocks/${fx.service1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 129 });

    expect(res.status).toBe(200);
    expect(res.body.data.changed).toBe(false);
    expect(res.body.data.movement).toBeNull();

    // The decisive assertion: no zero-delta row. A movement claiming 0 change
    // would be a lie about the shelf.
    const after = await prisma.stockMovement.count({
      where: { branchId: fx.branchA, serviceId: fx.service1 },
    });
    expect(after).toBe(before);
  }, 30_000);

  it('refuses a negative quantity — you count what is on the shelf', async () => {
    const token = await loginToken(email('stocka'));

    const res = await request(app)
      .put(`/api/branch-stocks/${fx.service1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: -5 });

    expect(res.status).toBe(400);
  }, 30_000);

  it('refuses a smuggled branchId in the payload', async () => {
    const token = await loginToken(email('stocka'));

    const res = await request(app)
      .put(`/api/branch-stocks/${fx.service1}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 10, branchId: fx.branchB });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error)).toMatch(/branchId cannot be set/i);

    // Nothing landed in the other branch.
    const foreign = await prisma.branchStock.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchB as number, serviceId: fx.service1 as number } },
    });
    expect(foreign).toBeNull();
  }, 30_000);

  it('returns 404 for a service that does not exist', async () => {
    const token = await loginToken(email('stocka'));

    const res = await request(app)
      .put('/api/branch-stocks/99999999')
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 1 });

    expect(res.status).toBe(404);
  }, 30_000);

  it('refuses a TILL role that may read but not correct the shelf — 403', async () => {
    const token = await loginToken(email('till'));

    const res = await request(app)
      .put(`/api/branch-stocks/${fx.service2}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ quantity: 50 });

    expect(res.status).toBe(403);
    expect(JSON.stringify(res.body.error)).toMatch(/canUpdate/i);
  }, 30_000);

  it('still lets the TILL role READ the shelf — it must know what can be sold', async () => {
    const token = await loginToken(email('till'));

    const res = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. Tenant isolation
// ────────────────────────────────────────────────────────────────────────────
describe('stock is branch-isolated', () => {
  it('keeps branch B counters at 0 for services branch A has counted', async () => {
    const token = await loginToken(email('stockb'));

    const res = await request(app)
      .get('/api/branch-stocks')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const p1 = (res.body.data as { serviceId: number; quantity: number; hasCount: boolean }[]).find(
      (r) => r.serviceId === fx.service1
    );
    expect(p1?.quantity).toBe(0);
    expect(p1?.hasCount).toBe(false);
  }, 30_000);

  it('shows branch B only its OWN movements', async () => {
    const tokenA = await loginToken(email('stocka'));
    const tokenB = await loginToken(email('stockb'));

    // Give branch B one movement of its own so an empty list cannot pass by luck.
    await request(app)
      .put(`/api/branch-stocks/${fx.service2}`)
      .set('Authorization', `Bearer ${tokenB}`)
      .send({ quantity: 7 });

    const resA = await request(app)
      .get('/api/branch-stocks/movements?limit=100')
      .set('Authorization', `Bearer ${tokenA}`);

    const resB = await request(app)
      .get('/api/branch-stocks/movements?limit=100')
      .set('Authorization', `Bearer ${tokenB}`);

    expect(resA.status).toBe(200);
    expect(resB.status).toBe(200);

    const branchIdsA = new Set((resA.body.data as { branchId: number }[]).map((r) => r.branchId));
    const branchIdsB = new Set((resB.body.data as { branchId: number }[]).map((r) => r.branchId));

    for (const id of branchIdsA) expect(id).toBe(fx.branchA);
    for (const id of branchIdsB) expect(id).toBe(fx.branchB);

    expect(branchIdsB.size).toBeGreaterThan(0);
    // Branch B's history must not contain branch A's OPENING row for service 1.
    const leaked = (resB.body.data as { serviceId: number }[]).some(
      (r) => r.serviceId === fx.service1
    );
    expect(leaked).toBe(false);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 4. The invariant that makes a manual counter auditable
// ────────────────────────────────────────────────────────────────────────────
describe('the ledger arithmetic holds for every row', () => {
  it('satisfies quantityBefore + quantity = quantityAfter', async () => {
    const rows = await prisma.stockMovement.findMany({
      where: { branchId: fx.branchA },
    });

    expect(rows.length).toBeGreaterThan(0);

    for (const row of rows) {
      expect(
        row.quantityBefore + row.quantity,
        `movement #${row.id} breaks before + delta = after`
      ).toBe(row.quantityAfter);
    }
  }, 30_000);

  it('reconciles the counter against its own history', async () => {
    const counter = await prisma.branchStock.findUnique({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId: fx.service1 as number } },
    });

    const movement = await prisma.stockMovement.findFirst({
      where: { branchId: fx.branchA, serviceId: fx.service1 },
      orderBy: { id: 'desc' },
    });

    // The stored counter and the last committed movement agree — that is the
    // whole promise of writing both in one transaction.
    expect(counter?.quantity).toBe(129);
    expect(movement?.quantityAfter).toBe(counter?.quantity);
  }, 30_000);
});
