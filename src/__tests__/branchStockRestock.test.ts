/**
 * `POST /api/branch-stocks/restock` — stock ARRIVING at a branch, no money.
 *
 * The assertions that matter:
 *
 *   * a first receipt CREATES the shelf row and still calls its movement
 *     `TRANSFER_IN` (not `OPENING` — "this arrived" is not "here is the first
 *     count of what was already here"),
 *   * a second receipt ADDS to the counter instead of overwriting it, because
 *     two devices filing a delivery each send a delta and neither may erase the
 *     other,
 *   * one bad line rejects the WHOLE receipt — no half-applied delivery note,
 *   * duplicates, zero/negative/fractional deltas, unknown ids, non-stock
 *     services, inactive services and another branch's private item are all 400,
 *   * a cashier (who may only READ the shelf) is refused 403,
 *   * a spoofed `X-Branch-Id` cannot move a branch-scoped user's write, and an
 *     ALL-scoped user that selected no branch is refused rather than silently
 *     writing into an arbitrary one,
 *   * NO expense row is created: that is the entire difference from
 *     `POST /api/expenses` with `kind: "RESTOCK"`.
 *
 * Fixtures are private roles/branches/services/users/tokens, removed in
 * `afterAll` children before parents (every FK here is ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'BranchRst!Passw0rd';

const email = (label: string) => `br.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  ownerRole: number;
  kasirRole: number;
  allRole: number;
  ownerA: number;
  allUser: number;
  itemSoap: number;
  itemSoftener: number;
  itemLow: number;
  itemNonStock: number;
  itemInactive: number;
  itemBranchB: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

async function shelfQuantity(branchId: number, serviceId: number): Promise<number | null> {
  const row = await prisma.branchStock.findUnique({
    where: { branchId_serviceId: { branchId, serviceId } },
  });
  return row?.quantity ?? null;
}

async function movementCount(branchId: number): Promise<number> {
  return prisma.stockMovement.count({ where: { branchId } });
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // Branch owner: the shelf-write grant, which is what restock checks.
  const ownerRole = await prisma.role.create({
    data: { name: `ROLE-BR-OWNER-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.ownerRole = ownerRole.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: ownerRole.id, menu: 'branchStock', canRead: true, canUpdate: true },
  });
  await prisma.roleMenuGrant.create({
    data: { roleId: ownerRole.id, menu: 'stockMovements', canRead: true },
  });

  // Cashier: reads the shelf, cannot write it. Must be refused.
  const kasirRole = await prisma.role.create({
    data: { name: `ROLE-BR-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.kasirRole = kasirRole.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: kasirRole.id, menu: 'branchStock', canRead: true },
  });

  // Pusat: ALL scope, same shelf-write grant — used for the "no branch picked" case.
  const allRole = await prisma.role.create({
    data: { name: `ROLE-BR-ALL-${RUN}`, isSuper: false, scopeType: 'ALL', isSystem: false },
  });
  fx.allRole = allRole.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: allRole.id, menu: 'branchStock', canRead: true, canUpdate: true },
  });

  const branchA = await prisma.branch.create({
    data: { code: `BR-BR-A-${RUNU}`, name: `BranchRestock A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-BR-B-${RUNU}`, name: `BranchRestock B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number | null, roleId: number) =>
    prisma.user.create({
      data: {
        name: `BranchRestock ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.ownerA = (await mkUser('ownera', branchA.id, ownerRole.id)).id;
  await mkUser('kasira', branchA.id, kasirRole.id);
  fx.allUser = (await mkUser('all', null, allRole.id)).id;

  const mkService = (label: string, overrides: Record<string, unknown> = {}) =>
    prisma.service.create({
      data: {
        code: `BR-${label}-${RUNU}`,
        name: `BranchRestock ${label}`,
        category: 'ITEM',
        unitType: 'ITEM',
        price: '5000.00',
        isActive: true,
        tracksStock: true,
        minStock: 2,
        ...overrides,
      },
    });

  fx.itemSoap = (await mkService('SOAP')).id;
  fx.itemSoftener = (await mkService('SOFTENER')).id;
  // High reorder threshold so a small receipt lands in MENIPIS, not AMAN.
  fx.itemLow = (await mkService('LOW', { minStock: 50 })).id;
  // Global but not stock-tracked: there is no shelf to raise.
  fx.itemNonStock = (await mkService('NONSTOCK', { tracksStock: false })).id;
  // Global but inactive: cannot be stocked any more.
  fx.itemInactive = (await mkService('INACTIVE', { isActive: false })).id;
  // Branch B's private item: branch A must not be able to receive it.
  fx.itemBranchB = (await mkService('BPRIVATE', { branchId: branchB.id })).id;
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.expense.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.ownerRole, fx.kasirRole, fx.allRole].filter(
    (id): id is number => typeof id === 'number'
  );
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. Receipts
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/branch-stocks/restock', () => {
  it('creates the shelf row on a first receipt and logs TRANSFER_IN, not OPENING', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({
        note: 'Central warehouse delivery',
        items: [{ serviceId: fx.itemSoap, quantity: 20 }],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.branchId).toBe(fx.branchA);
    expect(res.body.data.totalLines).toBe(1);
    expect(res.body.data.totalQuantity).toBe(20);

    const line = res.body.data.items[0];
    expect(line.serviceId).toBe(fx.itemSoap);
    expect(line.quantity).toBe(20);
    expect(line.quantityBefore).toBe(0);
    expect(line.quantityAfter).toBe(20);
    expect(line.status).toBe('AMAN');
    expect(line.belowMinStock).toBe(false);
    expect(typeof line.movementId).toBe('number');

    // The counter now exists and holds what arrived.
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(20);

    const movement = await prisma.stockMovement.findUnique({ where: { id: line.movementId } });
    expect(movement?.type).toBe('TRANSFER_IN');
    expect(movement?.quantity).toBe(20);
    expect(movement?.quantityBefore).toBe(0);
    expect(movement?.quantityAfter).toBe(20);
    expect(movement?.note).toBe('Central warehouse delivery');
    expect(movement?.createdById).toBe(fx.ownerA);
    expect(movement?.branchId).toBe(fx.branchA);

    // The whole point: no money moved, so no expense header exists.
    expect(await prisma.expense.count({ where: { branchId: fx.branchA } })).toBe(0);
  }, 30_000);

  it('adds to the existing counter instead of overwriting it', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ serviceId: fx.itemSoap, quantity: 10 }] });

    expect(res.status).toBe(201);
    expect(res.body.data.items[0].quantityBefore).toBe(20);
    expect(res.body.data.items[0].quantityAfter).toBe(30);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(30);
  }, 30_000);

  it('applies a multi-line receipt and reports the sum of the deltas', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [
          { serviceId: fx.itemSoap, quantity: 5 },
          { serviceId: fx.itemSoftener, quantity: 7 },
          { serviceId: fx.itemLow, quantity: 5 },
        ],
      });

    expect(res.status).toBe(201);
    expect(res.body.data.totalLines).toBe(3);
    // 5 + 7 + 5 — the delta, not the shelf total.
    expect(res.body.data.totalQuantity).toBe(17);

    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(35);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoftener as number)).toBe(7);
    expect(await shelfQuantity(fx.branchA as number, fx.itemLow as number)).toBe(5);

    // A service whose reorder threshold is above the new quantity is MENIPIS.
    const lowLine = (res.body.data.items as Array<Record<string, unknown>>).find(
      (item) => item.serviceId === fx.itemLow
    );
    expect(lowLine?.status).toBe('MENIPIS');
    expect(lowLine?.belowMinStock).toBe(true);
    expect(lowLine?.minStock).toBe(50);
  }, 30_000);

  // ──────────────────────────────────────────────────────────────────────────
  // 2. Refusals — all 400, none of them write anything
  // ──────────────────────────────────────────────────────────────────────────
  it('refuses a duplicate serviceId and names it', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [
          { serviceId: fx.itemSoap, quantity: 1 },
          { serviceId: fx.itemSoap, quantity: 2 },
        ],
      });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/duplicate serviceId/);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(35);
  }, 30_000);

  it('refuses a zero, negative or fractional delta', async () => {
    const token = await loginToken(email('ownera'));

    for (const quantity of [0, -5, 2.5]) {
      const res = await request(app)
        .post('/api/branch-stocks/restock')
        .set('Authorization', `Bearer ${token}`)
        .send({ items: [{ serviceId: fx.itemSoap, quantity }] });

      expect(res.status).toBe(400);
    }

    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(35);
  }, 30_000);

  it('refuses a service that does not track stock', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ serviceId: fx.itemNonStock, quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/does not track stock/);
  }, 30_000);

  it('refuses an inactive service', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ serviceId: fx.itemInactive, quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/is inactive/);
  }, 30_000);

  it("refuses another branch's private item", async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ serviceId: fx.itemBranchB, quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/not available in this branch/);
    expect(await shelfQuantity(fx.branchA as number, fx.itemBranchB as number)).toBeNull();
  }, 30_000);

  it('refuses an unknown service id', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ serviceId: 99_999_999, quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/not available in this branch/);
  }, 30_000);

  it('refuses a body that carries branchId — the branch comes from the session', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({ branchId: fx.branchB, items: [{ serviceId: fx.itemSoap, quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(35);
  }, 30_000);

  it('leaves the shelf untouched when one line is invalid', async () => {
    const token = await loginToken(email('ownera'));
    const movementsBefore = await movementCount(fx.branchA as number);

    // Line 1 is perfectly valid; line 2 is not. Nothing may be applied.
    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({
        items: [
          { serviceId: fx.itemSoap, quantity: 3 },
          { serviceId: fx.itemNonStock, quantity: 1 },
        ],
      });

    expect(res.status).toBe(400);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(35);
    expect(await movementCount(fx.branchA as number)).toBe(movementsBefore);
  }, 30_000);

  // ──────────────────────────────────────────────────────────────────────────
  // 3. Authorization and tenancy
  // ──────────────────────────────────────────────────────────────────────────
  it('refuses a cashier who may only read the shelf', async () => {
    const token = await loginToken(email('kasira'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ serviceId: fx.itemSoap, quantity: 1 }] });

    expect(res.status).toBe(403);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoap as number)).toBe(35);
  }, 30_000);

  it('ignores a spoofed X-Branch-Id for a branch-scoped owner', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('X-Branch-Id', String(fx.branchB))
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ serviceId: fx.itemSoftener, quantity: 4 }] });

    expect(res.status).toBe(201);
    // The write landed in the caller's own branch, never in the header's.
    expect(res.body.data.branchId).toBe(fx.branchA);
    expect(await shelfQuantity(fx.branchA as number, fx.itemSoftener as number)).toBe(11);
    expect(await shelfQuantity(fx.branchB as number, fx.itemSoftener as number)).toBeNull();
  }, 30_000);

  it('refuses an ALL-scoped caller that selected no branch', async () => {
    const token = await loginToken(email('all'));

    const res = await request(app)
      .post('/api/branch-stocks/restock')
      .set('Authorization', `Bearer ${token}`)
      .send({ items: [{ serviceId: fx.itemSoap, quantity: 1 }] });

    expect(res.status).toBe(400);
    expect(String(res.body.error.message)).toMatch(/Select a branch before restocking/);
  }, 30_000);

  // ──────────────────────────────────────────────────────────────────────────
  // 4. The ledger explains the counter
  // ──────────────────────────────────────────────────────────────────────────
  it('shows every receipt in the movement history as TRANSFER_IN', async () => {
    const token = await loginToken(email('ownera'));

    const res = await request(app)
      .get('/api/branch-stocks/movements?type=TRANSFER_IN&limit=100')
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);

    const rows = res.body.data as Array<Record<string, unknown>>;
    expect(rows.length).toBeGreaterThanOrEqual(6);
    expect(rows.every((row) => row.type === 'TRANSFER_IN')).toBe(true);

    // Every receipt is accounted for: the sum of the deltas equals the shelf.
    const soapDeltas = rows
      .filter((row) => row.serviceId === fx.itemSoap)
      .reduce((sum, row) => sum + Number(row.quantity), 0);
    expect(soapDeltas).toBe(await shelfQuantity(fx.branchA as number, fx.itemSoap as number));
  }, 30_000);
});
