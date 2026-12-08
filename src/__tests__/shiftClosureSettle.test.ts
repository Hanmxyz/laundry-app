/**
 * SETTLEMENT of an auto-closed shift (PATCH /api/shift-closures/:id/settle).
 *
 * The bug this closes: `POST /api/shift-closures/auto` (fired at logout) writes
 * the row with `physicalCash`/`settledAt`/`late` NULL, and the UNIQUE
 * (branch, date, shift) index turns any second POST into a 409 — so before this
 * route every auto-closed shift stayed CLOSED_UNSETTLED forever and no variance
 * was ever recorded. The rules under test:
 *
 *   * any cashier of the branch counts the drawer (it is not owner-only), and
 *     the settle FILLS the existing row: 200, `settled: true`, `settledAt` set,
 *     `variance = physicalCash - cash`, `settledBy`/`settledByName` naming the
 *     counter,
 *   * the row count of `shift_closures` never grows — settling is an UPDATE,
 *     and a second row would be the very bug being fixed,
 *   * the count is written ONCE: a second settle is a 409, and so is settling a
 *     row that a MANUAL close already settled,
 *   * unknown id and another branch's id are both 404 (not 403 — the row simply
 *     does not exist for this caller),
 *   * the body is strict: missing `physicalCash`, a non-money string and a
 *     payload `branchId` are all 400,
 *   * `late` comes from the SAME timing rule as the manual close: inside the
 *     60-minute grace it is false, past it the settle still succeeds with
 *     `late: true` (no upper bound).
 *
 * Windows are computed from the Jakarta clock at fixture time, never hardcoded:
 * the rule under test depends on the wall clock.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { jakartaBusinessDate, jakartaMinutesOfDay } from '../domain/shared/jakarta';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'StlCls!Passw0rd';

const MINUTE_MS = 60_000;

const NOW = new Date();

/** `minutes` after midnight -> `HH:MM`. */
const hhmm = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/**
 * A window that ENDED `agoMinutes` minutes ago, filed under the business date it
 * ended on. It opens at 00:00, so the window never crosses midnight — the
 * crossing case is covered by the close-window suite, and this one is about the
 * settlement transition.
 */
function endedWindow(agoMinutes: number): { businessDate: string; startTime: string; endTime: string } {
  const endInstant = new Date(NOW.getTime() - agoMinutes * MINUTE_MS);
  return {
    businessDate: jakartaBusinessDate(endInstant),
    startTime: '00:00',
    endTime: hhmm(jakartaMinutesOfDay(endInstant)),
  };
}

/** Inside the grace: a settle now is punctual (`late === false`). */
const GRACE = endedWindow(30);
/** Past the grace: a settle now is still accepted, flagged `late === true`. */
const LATE = endedWindow(90);

const email = (label: string) => `stl.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  otherBranch: number;
  role: number;
  kasir: number;
  /** Ended 30 min ago — the drawer count lands inside the grace. */
  templateGrace: number;
  /** Ended 90 min ago — the drawer count lands past the grace. */
  templateLate: number;
  /** Ended 30 min ago; closed MANUALLY (already settled). */
  templateManual: number;
  /** Ended 30 min ago; used for the strict-body 400s. */
  templateBody: number;
  /** Ended 30 min ago; a second one, so the 400 case never collides on the
   * UNIQUE (branch, date, shift) index with the double-settle case. */
  templateBody2: number;
  /** Ended 30 min ago, in ANOTHER branch — settling it is a 404. */
  templateForeign: number;
  /** Pre-existing closure row in the other branch. */
  foreignClosure: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

const autoClose = (token: string, body: Record<string, unknown>) =>
  request(app).post('/api/shift-closures/auto').set('Authorization', `Bearer ${token}`).send(body);

const settle = (token: string, id: number | string, body: Record<string, unknown>) =>
  request(app)
    .patch(`/api/shift-closures/${id}/settle`)
    .set('Authorization', `Bearer ${token}`)
    .send(body);

/** Row count of shift_closures for a branch — the "never a second row" anchor. */
const closureCount = (branchId: number) => prisma.shiftClosure.count({ where: { branchId } });

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-STL-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['shiftTemplates', { canRead: true }],
    ['shiftClosures', { canRead: true, canCreate: true, canUpdate: true }],
    ['reports', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: role.id, menu, ...flags } });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-STL-${RUNU}`, name: `Settle Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  // A second branch, to prove the settle is tenant-scoped (404, never 403).
  const otherBranch = await prisma.branch.create({
    data: { code: `BR-STL2-${RUNU}`, name: `Settle Other Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.otherBranch = otherBranch.id;

  fx.kasir = (
    await prisma.user.create({
      data: {
        name: `Settle Kasir ${RUN}`,
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  const mkTemplate = (branchId: number, label: string, window: { startTime: string; endTime: string }) =>
    prisma.shiftTemplate.create({
      data: {
        branchId,
        name: `Settle ${label} ${RUN}`,
        startTime: new Date(`1970-01-01T${window.startTime}:00.000Z`),
        endTime: new Date(`1970-01-01T${window.endTime}:00.000Z`),
        isActive: true,
      },
    });

  fx.templateGrace = (await mkTemplate(branch.id, 'grace', GRACE)).id;
  fx.templateLate = (await mkTemplate(branch.id, 'late', LATE)).id;
  fx.templateManual = (await mkTemplate(branch.id, 'manual', GRACE)).id;
  fx.templateBody = (await mkTemplate(branch.id, 'body', GRACE)).id;
  fx.templateBody2 = (await mkTemplate(branch.id, 'body2', GRACE)).id;
  fx.templateForeign = (await mkTemplate(otherBranch.id, 'foreign', GRACE)).id;

  // A closure row that belongs to the OTHER branch. Written straight through
  // Prisma: the point is that branch A cannot even see it, and going through the
  // API would need a second login for no extra coverage.
  const foreignClosure = await prisma.shiftClosure.create({
    data: {
      branchId: otherBranch.id,
      businessDate: new Date(`${GRACE.businessDate}T00:00:00.000Z`),
      shiftTemplateId: fx.templateForeign as number,
      cash: '0.00',
      qris: '0.00',
      receivable: '0.00',
      expenses: '0.00',
      orderCount: 0,
      physicalCash: null,
      variance: null,
      settledAt: null,
      late: null,
      snapshot: { branchId: otherBranch.id, shiftTemplateId: fx.templateForeign },
    },
  });
  fx.foreignClosure = foreignClosure.id;
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branch, fx.otherBranch].filter((id): id is number => typeof id === 'number');

  // Closures before templates before users before branches: shift_closures has
  // a RESTRICT FK to both the branch and the shift template.
  await prisma.order.updateMany({ where: { branchId: { in: branchIds } }, data: { voidRequestId: null } });
  await prisma.shiftClosure.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.voidRequest.deleteMany({ where: { branchId: { in: branchIds } } });
  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

describe('PATCH /api/shift-closures/:id/settle', () => {
  it('lets a KASIR settle an auto-closed row, filling the SAME row', async () => {
    const token = await loginToken(email('kasir'));

    // 1) The logout auto close: closed, not settled.
    const closed = await autoClose(token, {
      businessDate: GRACE.businessDate,
      shiftTemplateId: fx.templateGrace,
    });
    expect(closed.status).toBe(201);
    const id = closed.body.data.id as number;
    expect(closed.body.data.settled).toBe(false);
    expect(closed.body.data.settledAt).toBeNull();

    const before = await closureCount(fx.branch as number);

    // 2) The cashier counts the drawer later. `cash` is 0.00 (no trading), so
    //    the whole physical count is variance.
    const res = await settle(token, id, { physicalCash: '12500.50' });

    expect(res.status).toBe(200);
    const data = res.body.data;
    expect(data.id).toBe(id);
    expect(data.settled).toBe(true);
    expect(typeof data.settledAt).toBe('string');
    expect(Number(data.physicalCash)).toBe(12500.5);
    expect(Number(data.variance)).toBe(12500.5);
    // The drawer was counted by the CASHIER, and the response names them.
    expect(data.settledBy).toBe(fx.kasir);
    expect(data.settledByName).toContain('Settle Kasir');
    // Inside the 60-minute grace, so punctual.
    expect(data.late).toBe(false);
    // The frozen snapshot is untouched by the settle.
    expect(typeof data.snapshot).toBe('object');

    // 3) No second row: still exactly one closure for the branch, same id.
    const after = await closureCount(fx.branch as number);
    expect(after).toBe(1);
    const row = await prisma.shiftClosure.findFirst({
      where: { branchId: fx.branch, shiftTemplateId: fx.templateGrace },
    });
    expect(row?.id).toBe(id);
    expect(row?.settledBy).toBe(fx.kasir);
    expect(Number(row?.variance)).toBe(12500.5);
  }, 30_000);

  it('refuses a second settle on the same row (409) — the count is written once', async () => {
    const token = await loginToken(email('kasir'));

    const closed = await autoClose(token, {
      businessDate: GRACE.businessDate,
      shiftTemplateId: fx.templateBody,
    });
    expect(closed.status).toBe(201);
    const id = closed.body.data.id as number;

    const first = await settle(token, id, { physicalCash: '1000.00' });
    expect(first.status).toBe(200);

    const second = await settle(token, id, { physicalCash: '2000.00' });
    expect(second.status).toBe(409);
    expect(String(second.body.error.message)).toMatch(/already settled/);

    // The first count survived untouched — a rejected settle writes nothing.
    const row = await prisma.shiftClosure.findUnique({ where: { id } });
    expect(Number(row?.physicalCash)).toBe(1000);
    expect(Number(row?.variance)).toBe(1000);
  }, 30_000);

  it('refuses to settle a row that a MANUAL close already settled (409)', async () => {
    const token = await loginToken(email('kasir'));

    // A manual close carries the drawer count, so the row is born settled.
    const closed = await request(app)
      .post('/api/shift-closures')
      .set('Authorization', `Bearer ${token}`)
      .send({
        businessDate: GRACE.businessDate,
        shiftTemplateId: fx.templateManual,
        physicalCash: '5000.00',
      });
    expect(closed.status).toBe(201);
    expect(closed.body.data.settled).toBe(true);

    const res = await settle(token, closed.body.data.id, { physicalCash: '5000.00' });
    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/already settled/);
  }, 30_000);

  it('404 for an unknown id and for another branch\'s row', async () => {
    const token = await loginToken(email('kasir'));

    const unknown = await settle(token, 999_999_999, { physicalCash: '0.00' });
    expect(unknown.status).toBe(404);

    // Foreign branch: the row exists, but not for this caller — 404, not 403,
    // exactly like GET /api/shift-closures/:id.
    const foreign = await settle(token, fx.foreignClosure as number, { physicalCash: '0.00' });
    expect(foreign.status).toBe(404);

    // And it stayed unsettled: the rejected call wrote nothing.
    const row = await prisma.shiftClosure.findUnique({ where: { id: fx.foreignClosure } });
    expect(row?.settledAt).toBeNull();
    expect(row?.settledBy).toBeNull();
  }, 30_000);

  it('rejects a body without physicalCash, with a non-money string, or with branchId (400)', async () => {
    const token = await loginToken(email('kasir'));

    const closed = await autoClose(token, {
      businessDate: GRACE.businessDate,
      shiftTemplateId: fx.templateBody2,
    });
    expect(closed.status).toBe(201);
    const id = closed.body.data.id as number;

    const missing = await settle(token, id, {});
    expect(missing.status).toBe(400);

    const notMoney = await settle(token, id, { physicalCash: '12,500' });
    expect(notMoney.status).toBe(400);

    const withBranch = await settle(token, id, { physicalCash: '1000.00', branchId: 1 });
    expect(withBranch.status).toBe(400);

    // Still unsettled after three refused bodies.
    const row = await prisma.shiftClosure.findUnique({ where: { id } });
    expect(row?.settledAt).toBeNull();
  }, 30_000);

  it('accepts a settle past the grace window and flags it late', async () => {
    const token = await loginToken(email('kasir'));

    // The window ended 90 minutes ago, so the count is past the 60-minute grace.
    const closed = await autoClose(token, {
      businessDate: LATE.businessDate,
      shiftTemplateId: fx.templateLate,
    });
    expect(closed.status).toBe(201);
    const id = closed.body.data.id as number;

    const res = await settle(token, id, { physicalCash: '0.00' });
    expect(res.status).toBe(200);
    expect(res.body.data.late).toBe(true);
    expect(res.body.data.settled).toBe(true);
  }, 30_000);
});
