/**
 * AUTO shift close acceptance gate (POST /api/shift-closures/auto).
 *
 * The rules under test:
 *   * the close SUCCEEDS once the Jakarta wall clock is past the shift
 *     template's window end (a very early window "00:01-00:02" is always in
 *     the past by test time), producing the same closure record as the
 *     manual close (recomputed recap, no physical cash),
 *   * a SECOND auto close of the same (branch, date, shift) is 409
 *     'already closed' — the UNIQUE index is the idempotency anchor,
 *   * an auto close of a shift whose window CONTAINS 'now' is 409
 *     'Shift window not ended yet',
 *   * a PENDING void request on an order of that (branch, date, shift)
 *     blocks the close with 409.
 *
 * Fixture discipline identical to wave4.test.ts: per-run token suffixes,
 * children deleted before parents in `afterAll`.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { jakartaBusinessDate } from '../domain/shared/jakarta';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'AutoCl!Passw0rd';
const TODAY = jakartaBusinessDate();
/**
 * One day before TODAY. The ended/blocked shift windows open one minute
 * after midnight; when the suite runs right after the Jakarta midnight the
 * usecase's "not even started today" guard would fire for businessDate =
 * today. Filing those fixtures under YESTERDAY keeps the test stable at ANY
 * wall-clock time (the guard only applies when businessDate === today, and
 * the recap simply reads that business date's orders).
 */
const YESTERDAY = jakartaBusinessDate(new Date(Date.now() - 24 * 60 * 60 * 1000));

const email = (label: string) => `ac.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  roleKasir: number;
  kasir: number;
  owner: number;
  /** Window 00:01-00:02 — always already ended at test time. */
  templateEnded: number;
  /** Window 00:00-23:59 — always contains 'now'. */
  templateActive: number;
  /** Ended window whose shift carries a PENDING void. */
  templateBlocked: number;
  orderBlocked: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const roleKasir = await prisma.role.create({
    data: { name: `ROLE-AC-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleKasir = roleKasir.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['shiftTemplates', { canRead: true }],
    ['voidRequests', { canRead: true, canCreate: true }],
    ['shiftClosures', { canRead: true, canCreate: true }],
    ['reports', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: roleKasir.id, menu, ...flags } });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-AC-${RUNU}`, name: `AutoClose Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  const mkUser = (label: string) =>
    prisma.user.create({
      data: {
        name: `AutoClose ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: roleKasir.id,
        branchId: branch.id,
      },
    });

  fx.kasir = (await mkUser('kasir')).id;
  fx.owner = (await mkUser('owner')).id;

  const mkTemplate = (label: string, startTime: string, endTime: string) =>
    prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `AutoClose ${label} ${RUN}`,
        startTime: new Date(`1970-01-01T${startTime}:00.000Z`),
        endTime: new Date(`1970-01-01T${endTime}:00.000Z`),
        isActive: true,
      },
    });

  // 00:01-00:02: whatever the Jakarta clock says, a 1-minute window that
  // opened one minute after midnight has ended — and `businessDate = today`
  // is valid because the window's Jakarta day has passed (or 'now' is past
  // its end, which is the guard the usecase actually checks).
  fx.templateEnded = (await mkTemplate('ended', '00:01', '00:02')).id;
  fx.templateActive = (await mkTemplate('active', '00:00', '23:59')).id;
  fx.templateBlocked = (await mkTemplate('blocked', '00:03', '00:04')).id;

  const businessDate = new Date(`${YESTERDAY}T00:00:00.000Z`);

  // One known nota in the ENDED shift so the auto-closed recap has content:
  // total 12000, paid 12000 CASH.
  const order1 = await prisma.order.create({
    data: {
      branchId: branch.id,
      code: `IST-${YESTERDAY.replaceAll('-', '')}-001`,
      dailySeq: 1,
      businessDate,
      shiftId: fx.templateEnded as number,
      customerName: 'AutoClose Cust 1',
      status: 'RECEIVED',
      subtotal: '12000.00',
      total: '12000.00',
      paidAmount: '12000.00',
      bbAmount: '0.00',
      createdById: fx.kasir as number,
    },
  });
  await prisma.payment.create({
    data: {
      branchId: branch.id,
      orderId: order1.id,
      shiftId: fx.templateEnded as number,
      method: 'CASH',
      amount: '12000.00',
      tenderedAmount: '12000.00',
      changeAmount: '0.00',
      receivedById: fx.kasir as number,
    },
  });

  // An order in the BLOCKED shift with a PENDING void request.
  const orderBlocked = await prisma.order.create({
    data: {
      branchId: branch.id,
      code: `IST-${YESTERDAY.replaceAll('-', '')}-002`,
      dailySeq: 2,
      businessDate,
      shiftId: fx.templateBlocked as number,
      customerName: 'AutoClose Cust 2',
      status: 'RECEIVED',
      subtotal: '9000.00',
      total: '9000.00',
      paidAmount: '9000.00',
      bbAmount: '0.00',
      createdById: fx.kasir as number,
    },
  });
  fx.orderBlocked = orderBlocked.id;
  await prisma.payment.create({
    data: {
      branchId: branch.id,
      orderId: orderBlocked.id,
      shiftId: fx.templateBlocked as number,
      method: 'CASH',
      amount: '9000.00',
      tenderedAmount: '9000.00',
      changeAmount: '0.00',
      receivedById: fx.kasir as number,
    },
  });
  await prisma.voidRequest.create({
    data: {
      branchId: branch.id,
      orderId: orderBlocked.id,
      reason: 'Salah nota',
      requestedBy: fx.kasir as number,
      decision: 'PENDING',
    },
  });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branch].filter((id): id is number => typeof id === 'number');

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

  const roleIds = [fx.roleKasir].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

const postAuto = (token: string, body: Record<string, unknown>) =>
  request(app).post('/api/shift-closures/auto').set('Authorization', `Bearer ${token}`).send(body);

describe('POST /api/shift-closures/auto', () => {
  it("409 'Shift window not ended yet' while the window contains now", async () => {
    const token = await loginToken(email('kasir'));

    const res = await postAuto(token, { businessDate: TODAY, shiftTemplateId: fx.templateActive });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/Shift window not ended yet/);
  }, 30_000);

  it('succeeds after the window end and creates a closure identical to the manual one', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postAuto(token, { businessDate: YESTERDAY, shiftTemplateId: fx.templateEnded });

    expect(res.status).toBe(201);
    const data = res.body.data;
    expect(data.branchId).toBe(fx.branch);
    expect(data.businessDate).toBe(YESTERDAY);
    expect(data.shiftTemplateId).toBe(fx.templateEnded);
    // Server-recomputed recap of the known nota.
    expect(Number(data.cash)).toBe(12000);
    expect(Number(data.qris)).toBe(0);
    expect(data.orderCount).toBe(1);
    // An auto close never carries a drawer count.
    expect(data.physicalCash).toBeNull();
    expect(data.variance).toBeNull();
    // closedBy is the caller.
    expect(data.closedBy).toBe(fx.kasir);
    expect(data.closedByName).toBe('AutoClose kasir');
  }, 30_000);

  it("409 'already closed' on a repeat auto close (idempotency anchor)", async () => {
    const token = await loginToken(email('owner'));

    const res = await postAuto(token, { businessDate: YESTERDAY, shiftTemplateId: fx.templateEnded });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/already closed/);
  }, 30_000);

  it('409 when a PENDING void request blocks the shift', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postAuto(token, { businessDate: YESTERDAY, shiftTemplateId: fx.templateBlocked });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/Pending void request blocks the close/);
    // Nothing was written.
    const closure = await prisma.shiftClosure.findFirst({
      where: { branchId: fx.branch, shiftTemplateId: fx.templateBlocked, businessDate: new Date(`${YESTERDAY}T00:00:00.000Z`) },
    });
    expect(closure).toBeNull();
  }, 30_000);

  it('rejects a payload that carries physicalCash (400) — a drawer count is a manual act', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postAuto(token, {
      businessDate: YESTERDAY,
      shiftTemplateId: fx.templateEnded,
      physicalCash: '12000.00',
    });

    expect(res.status).toBe(400);
  }, 30_000);
});
