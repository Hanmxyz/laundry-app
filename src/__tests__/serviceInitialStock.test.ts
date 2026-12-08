/**
 * Opening stock at service creation (`POST /api/services` with
 * `initialStock`) and the DERIVED `tracksStock` flag — Wave 5, option 1.
 *
 * The assertions that matter:
 *
 *   * an ITEM service created WITH `initialStock` gets its branch_stocks
 *     counters and one OPENING movement per line, all in ONE transaction
 *     with the service row;
 *   * an ITEM service created WITHOUT `initialStock` still works and is born
 *     `tracksStock: true` (the flag is derived from the category, never a
 *     client choice);
 *   * `initialStock` on a non-ITEM service is a 400 (same rule as minStock);
 *   * an unknown branchId is a 400 that names the branch and leaves NO
 *     service row behind (the whole create rolls back);
 *   * a BRANCH-scoped caller may only seed its OWN branch — another branch's
 *     id is a 403;
 *   * a duplicate branchId in the array is a 400;
 *   * PUT does not accept `initialStock` (create-only concept; later stock
 *     arrives via POST /api/branch-stocks/restock) — a PUT carrying it is a
 *     400;
 *   * flipping a service ITEM -> non-ITEM on update re-derives the flag and
 *     resets minStock to 0.
 *
 * Fixtures are private (branch, roles, users, template, services), removed in
 * `afterAll` children before parents, so the shared live `laundry_db` is left
 * exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'SvcInitStock!Passw0rd';

const email = (label: string) => `sis.${label}.${RUN}@test.local`;
const code = (label: string) => `SIS-${label}-${RUNU}`;

interface Fixtures {
  branchA: number;
  branchB: number;
  /** ALL-scoped, non-super role holder — may seed any branch via grants. */
  allRole: number;
  allUser: number;
  /** BRANCH-scoped role pinned to branch A. */
  branchRole: number;
  branchUser: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

/** Base ITEM service body; every case overrides at least `code`. */
const itemBody = (label: string, extra: Record<string, unknown> = {}) => ({
  code: code(label),
  name: `InitStock ${label}`,
  unitType: 'SASET',
  category: 'ITEM',
  price: 1500,
  minStock: 4,
  ...extra,
});

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // ALL-scoped role holding services.canCreate — an ALL caller may name ANY
  // branch in initialStock (the superadmin would work too, but this proves
  // the rule is scope-based, not is_super-based).
  const allRole = await prisma.role.create({
    data: { name: `ROLE-SIS-ALL-${RUN}`, isSuper: false, scopeType: 'ALL', isSystem: false },
  });
  fx.allRole = allRole.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: allRole.id, menu: 'services', canRead: true, canCreate: true, canUpdate: true },
  });

  // BRANCH-scoped role pinned to branch A — may only seed branch A.
  const branchRole = await prisma.role.create({
    data: { name: `ROLE-SIS-BR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.branchRole = branchRole.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: branchRole.id, menu: 'services', canRead: true, canCreate: true, canUpdate: true },
  });

  const branchA = await prisma.branch.create({
    data: { code: `BR-SIS-A-${RUNU}`, name: `InitStock Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-SIS-B-${RUNU}`, name: `InitStock Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, roleId: number, branchId: number | null) =>
    prisma.user.create({
      data: {
        name: `InitStock ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.allUser = (await mkUser('all', allRole.id, null)).id;
  fx.branchUser = (await mkUser('branch', branchRole.id, branchA.id)).id;
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  // Children before parents — every FK here is ON DELETE RESTRICT.
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.allRole, fx.branchRole].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('initialStock on POST /api/services', () => {
  it('creates branch_stocks counters and OPENING movements in the same transaction', async () => {
    const token = await loginToken(email('all'));

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('OPEN', {
        initialStock: [
          { branchId: fx.branchA, quantity: 25 },
          { branchId: fx.branchB, quantity: 10 },
        ],
      }));

    expect(res.status).toBe(201);
    expect(res.body.data.service.tracksStock).toBe(true);
    expect(res.body.data.service.category).toBe('ITEM');
    expect(res.body.data.initialStock).toHaveLength(2);

    const serviceId = res.body.data.service.id as number;

    // Both counters exist with the seeded quantities.
    for (const [branchId, quantity] of [
      [fx.branchA as number, 25],
      [fx.branchB as number, 10],
    ] as const) {
      const counter = await prisma.branchStock.findUniqueOrThrow({
        where: { branchId_serviceId: { branchId, serviceId } },
      });
      expect(counter.quantity).toBe(quantity);

      // And the OPENING ledger row explains it: before 0, after the seed.
      const movement = await prisma.stockMovement.findFirstOrThrow({
        where: { branchId, serviceId, type: 'OPENING' },
      });
      expect(movement.quantity).toBe(quantity);
      expect(movement.quantityBefore).toBe(0);
      expect(movement.quantityAfter).toBe(quantity);
      expect(movement.note).toBe('Opening stock at service creation');
      expect(movement.createdById).toBe(fx.allUser);
    }

    // The response lets the client verify what was written.
    for (const line of res.body.data.initialStock as Array<{
      branchId: number;
      quantity: number;
      branchStockId: number;
    }>) {
      const counter = await prisma.branchStock.findUniqueOrThrow({
        where: { id: line.branchStockId },
      });
      expect(counter.branchId).toBe(line.branchId);
      expect(counter.serviceId).toBe(serviceId);
      expect(counter.quantity).toBe(line.quantity);
    }
  }, 30_000);

  it('creates an ITEM service without initialStock (tracksStock still derived true)', async () => {
    const token = await loginToken(email('all'));

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('BARE'));

    expect(res.status).toBe(201);
    expect(res.body.data.service.tracksStock).toBe(true);
    expect(res.body.data.initialStock).toEqual([]);

    // No counter, no movement — "seeded nothing" is different from "counted 0".
    const serviceId = res.body.data.service.id as number;
    expect(await prisma.branchStock.count({ where: { serviceId } })).toBe(0);
    expect(await prisma.stockMovement.count({ where: { serviceId } })).toBe(0);
  }, 30_000);

  it('treats an empty initialStock array exactly like an absent key', async () => {
    const token = await loginToken(email('all'));

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('EMPTYARR', { initialStock: [] }));

    expect(res.status).toBe(201);
    expect(res.body.data.service.tracksStock).toBe(true);
    expect(res.body.data.initialStock).toEqual([]);
    expect(
      await prisma.branchStock.count({ where: { serviceId: res.body.data.service.id as number } })
    ).toBe(0);
  }, 30_000);

  it('refuses initialStock on a non-ITEM service with 400 and creates NO row', async () => {
    const token = await loginToken(email('all'));

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send({
        code: code('KGSEED'),
        name: `InitStock KG ${RUN}`,
        unitType: 'KG',
        category: 'FULL_SERVICE',
        price: 7000,
        initialStock: [{ branchId: fx.branchA, quantity: 5 }],
      });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/initialStock/);

    // PROOF nothing was written — no service, no counter, no movement.
    expect(await prisma.service.count({ where: { code: code('KGSEED') } })).toBe(0);
    expect(
      await prisma.stockMovement.count({ where: { note: 'Opening stock at service creation', service: { code: code('KGSEED') } } })
    ).toBe(0);
  }, 30_000);

  it('refuses an unknown branchId with 400 naming the branch and rolls the whole create back', async () => {
    const token = await loginToken(email('all'));
    const unknownBranchId = 99_999_999;

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('GHOST', {
        initialStock: [
          { branchId: fx.branchA, quantity: 3 },
          { branchId: unknownBranchId, quantity: 7 },
        ],
      }));

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/branch 99999999/);

    // The service row is NOT there — the seed and the create are one
    // transaction, so there is no orphan service with half its opening stock.
    expect(await prisma.service.count({ where: { code: code('GHOST') } })).toBe(0);
    expect(
      await prisma.branchStock.count({ where: { service: { code: code('GHOST') } } })
    ).toBe(0);
  }, 30_000);

  it('refuses a duplicate branchId in initialStock with 400', async () => {
    const token = await loginToken(email('all'));

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('DUP', {
        initialStock: [
          { branchId: fx.branchA, quantity: 5 },
          { branchId: fx.branchA, quantity: 9 },
        ],
      }));

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/Duplicate branchId/);
    expect(await prisma.service.count({ where: { code: code('DUP') } })).toBe(0);
  }, 30_000);

  it('refuses a BRANCH-scoped caller seeding another branch with 403', async () => {
    const token = await loginToken(email('branch'));

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('FOREIGN', {
        initialStock: [{ branchId: fx.branchB, quantity: 5 }],
      }));

    expect(res.status).toBe(403);
    expect(String(res.body.error.message)).toMatch(/outside your branch/);
    expect(await prisma.service.count({ where: { code: code('FOREIGN') } })).toBe(0);
  }, 30_000);

  it('lets a BRANCH-scoped caller seed its OWN branch (row is branch-owned)', async () => {
    const token = await loginToken(email('branch'));

    const res = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('OWN', {
        initialStock: [{ branchId: fx.branchA, quantity: 12 }],
      }));

    expect(res.status).toBe(201);
    // Phase 3C: the service row itself is BRANCH-OWNED (scope-forced).
    expect(res.body.data.service.branchId).toBe(fx.branchA);
    expect(res.body.data.service.tracksStock).toBe(true);
    expect(res.body.data.initialStock).toHaveLength(1);

    const serviceId = res.body.data.service.id as number;
    const counter = await prisma.branchStock.findUniqueOrThrow({
      where: { branchId_serviceId: { branchId: fx.branchA as number, serviceId } },
    });
    expect(counter.quantity).toBe(12);

    const movement = await prisma.stockMovement.findFirstOrThrow({
      where: { branchId: fx.branchA, serviceId, type: 'OPENING' },
    });
    expect(movement.createdById).toBe(fx.branchUser);
  }, 30_000);

  it('refuses initialStock on PUT with 400 (create-only concept)', async () => {
    const token = await loginToken(email('all'));

    const created = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('PUTSEED'));
    expect(created.status).toBe(201);
    const serviceId = created.body.data.service.id as number;

    const res = await request(app)
      .put(`/api/services/${serviceId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ initialStock: [{ branchId: fx.branchA, quantity: 100 }] });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/initialStock/);

    // Nothing moved: no counter, no movement.
    expect(
      await prisma.branchStock.count({ where: { serviceId } })
    ).toBe(0);
    expect(
      await prisma.stockMovement.count({ where: { serviceId } })
    ).toBe(0);
  }, 30_000);

  it('re-derives tracksStock and resets minStock when a category flips ITEM -> non-ITEM', async () => {
    const token = await loginToken(email('all'));

    const created = await request(app)
      .post('/api/services')
      .set('Authorization', `Bearer ${token}`)
      .send(itemBody('FLIP'));
    expect(created.status).toBe(201);
    expect(created.body.data.service.tracksStock).toBe(true);
    const serviceId = created.body.data.service.id as number;

    const res = await request(app)
      .put(`/api/services/${serviceId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'FULL_SERVICE' });

    expect(res.status).toBe(200);
    expect(res.body.data.category).toBe('FULL_SERVICE');
    // The DERIVED flag flipped with the category, and the now-meaningless
    // reorder threshold was reset instead of left stale.
    expect(res.body.data.tracksStock).toBe(false);
    expect(res.body.data.minStock).toBe(0);

    // Flipping back re-enables tracking.
    const back = await request(app)
      .put(`/api/services/${serviceId}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ category: 'ITEM' });
    expect(back.status).toBe(200);
    expect(back.body.data.tracksStock).toBe(true);
  }, 30_000);
});
