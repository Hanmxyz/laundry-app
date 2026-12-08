/**
 * Shift recap report acceptance gate (Android: RekapShift / Excel "Shift
 * Recap").
 *
 * Fixture: branch A runs one shift today with TWO cashiers, one stock-tracked
 * ITEM service (opening count 20), one global non-stock service, one PRIVATE
 * branch-A service, one COIN service ("Tambah Koin") and one VOIDED nota.
 *
 *   cashier A1: 3 pcs ITEM paid 15000 CASH, 1 KG private service paid 9000 CASH,
 *               and the author of a 2 KG global service paid 14000 QRIS by A2.
 *   cashier A2: 2 pcs ITEM of 10000 paid 4000 CASH with 6000 piutang, one coin
 *               top-up of 10000 CASH, and the receiver of the 14000 QRIS.
 *   voided:     5 pcs ITEM paid 25000 CASH — must not reach a single column.
 *
 * That single fixture proves the row granularity (union of creators and
 * receivers), the money columns, the proportional item split, the service
 * blocks, the Expenses-on-SUBTOTAL-only rule, the COIN exclusion, branch
 * isolation and the .xlsx twin.
 *
 * Fixtures follow stockItemReport.test.ts discipline: per-run token suffixes,
 * removed in `afterAll` children before parents (FKs are ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import ExcelJS from 'exceljs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { jakartaBusinessDate } from '../domain/shared/jakarta';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'ShfRep!Passw0rd';
const TODAY = jakartaBusinessDate();

const email = (label: string) => `shf.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleBranch: number;
  roleAll: number;
  adminA: number;
  adminB: number;
  cashierA1: number;
  cashierA2: number;
  templateA: number;
  templateB: number;
  itemSvc: number;
  globalSvc: number;
  privateSvcA: number;
  privateSvcB: number;
  coinSvc: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // BRANCH-scoped role with the `reports` menu key — enough for both twins.
  const roleBranch = await prisma.role.create({
    data: { name: `ROLE-SHF-BRANCH-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleBranch = roleBranch.id;
  await prisma.roleMenuGrant.create({ data: { roleId: roleBranch.id, menu: 'reports', canRead: true } });

  // ALL-scoped role: reads the consolidated sheet when no branch is selected.
  const roleAll = await prisma.role.create({
    data: { name: `ROLE-SHF-ALL-${RUN}`, isSuper: false, scopeType: 'ALL', isSystem: false },
  });
  fx.roleAll = roleAll.id;
  await prisma.roleMenuGrant.create({ data: { roleId: roleAll.id, menu: 'reports', canRead: true } });

  const branchA = await prisma.branch.create({
    data: { code: `BR-SHF-A-${RUNU}`, name: `ShiftRep Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-SHF-B-${RUNU}`, name: `ShiftRep Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number | null, roleId: number) =>
    prisma.user.create({
      data: {
        name: `ShiftRep ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId,
        branchId,
      },
    });

  fx.adminA = (await mkUser('adena', branchA.id, roleBranch.id)).id;
  fx.adminB = (await mkUser('adenb', branchB.id, roleBranch.id)).id;
  fx.cashierA1 = (await mkUser('kasir1', branchA.id, roleBranch.id)).id;
  fx.cashierA2 = (await mkUser('kasir2', branchA.id, roleBranch.id)).id;
  // Central-office profile: ALL scope, no branch of its own.
  await mkUser('pusat', null, roleAll.id);

  // All-day window so every nota written NOW lands inside the shift.
  const allDay = {
    startTime: new Date('1970-01-01T00:00:00.000Z'),
    endTime: new Date('1970-01-01T23:59:00.000Z'),
  };
  fx.templateA = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchA.id, name: `Shift SHF A ${RUN}`, ...allDay, isActive: true },
    })
  ).id;
  fx.templateB = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchB.id, name: `Shift SHF B ${RUN}`, ...allDay, isActive: true },
    })
  ).id;

  const mkItem = (label: string) =>
    prisma.service.create({
      data: {
        code: `SHF-ITEM-${label}-${RUNU}`,
        name: `ShiftRep Detergen ${label}`,
        category: 'ITEM',
        unitType: 'ITEM',
        price: '5000.00',
        isActive: true,
        tracksStock: true,
        minStock: 2,
      },
    });
  fx.itemSvc = (await mkItem('A')).id;

  const mkService = (label: string, branchId: number | null, unitType: 'KG' | 'COIN') =>
    prisma.service.create({
      data: {
        code: `SHF-SVC-${label}-${RUNU}`,
        name: `ShiftRep Layanan ${label}`,
        category: 'SELF_SERVICE',
        unitType,
        price: '7000.00',
        isActive: true,
        tracksStock: false,
        branchId,
      },
    });

  fx.globalSvc = (await mkService('Cuci', null, 'KG')).id;
  fx.privateSvcA = (await mkService('SetrikaA', branchA.id, 'KG')).id;
  fx.privateSvcB = (await mkService('SetrikaB', branchB.id, 'KG')).id;
  // "Tambah Koin" is a wallet top-up, not a service rendered: unitType COIN.
  fx.coinSvc = (
    await prisma.service.create({
      data: {
        code: `SHF-COIN-${RUNU}`,
        name: `Tambah Koin ${RUN}`,
        category: 'SELF_SERVICE',
        unitType: 'COIN',
        price: '10000.00',
        isActive: true,
        tracksStock: false,
        coinOut: 0,
      },
    })
  ).id;

  const businessDate = new Date(`${TODAY}T00:00:00.000Z`);
  let seq = 0;
  const nextCode = () => {
    seq += 1;
    return { code: `IST-${TODAY.replaceAll('-', '')}-${String(seq).padStart(3, '0')}`, dailySeq: seq };
  };

  const mkOrder = async (opts: {
    branchId: number;
    shiftId: number;
    createdById: number;
    subtotal: number;
    paid: number;
    bb: number;
    voided?: boolean;
  }) => {
    const { code, dailySeq } = nextCode();
    return prisma.order.create({
      data: {
        branchId: opts.branchId,
        ...code_daily(code, dailySeq),
        businessDate,
        shiftId: opts.shiftId,
        customerName: `ShiftRep Cust ${dailySeq}`,
        status: 'RECEIVED',
        subtotal: opts.subtotal.toFixed(2),
        total: opts.subtotal.toFixed(2),
        paidAmount: opts.paid.toFixed(2),
        bbAmount: opts.bb.toFixed(2),
        createdById: opts.createdById,
        voidedAt: opts.voided ? new Date() : null,
      },
    });
  };

  const mkLine = (orderId: number, branchId: number, serviceId: number, qty: string, unitPrice: string, subtotal: string) =>
    prisma.orderItem.create({
      data: {
        branchId,
        orderId,
        serviceId,
        name: `Line ${serviceId}`,
        qty,
        unitPrice,
        subtotal,
      },
    });

  const mkPayment = (
    orderId: number,
    branchId: number,
    shiftId: number,
    method: 'CASH' | 'QRIS',
    amount: string,
    receivedById: number
  ) =>
    prisma.payment.create({
      data: {
        branchId,
        orderId,
        shiftId,
        method,
        amount,
        tenderedAmount: method === 'CASH' ? amount : null,
        changeAmount: method === 'CASH' ? '0.00' : null,
        receivedById,
      },
    });

  // Opening shelf count for branch A: the movement ladder runs the counter
  // backwards (no movements at all), so Stok reads 20.
  await prisma.branchStock.create({ data: { branchId: branchA.id, serviceId: fx.itemSvc, quantity: 20 } });

  // Order 1 — cashier A1: 3 pcs ITEM, 15000 CASH received by A1.
  const order1 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA,
    createdById: fx.cashierA1 as number,
    subtotal: 15000,
    paid: 15000,
    bb: 0,
  });
  await mkLine(order1.id, branchA.id, fx.itemSvc as number, '3', '5000.00', '15000.00');
  await mkPayment(order1.id, branchA.id, fx.templateA, 'CASH', '15000.00', fx.cashierA1 as number);

  // Order 2 — authored by A1, 2 KG global service, 14000 QRIS received by A2.
  const order2 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA,
    createdById: fx.cashierA1 as number,
    subtotal: 14000,
    paid: 14000,
    bb: 0,
  });
  await mkLine(order2.id, branchA.id, fx.globalSvc as number, '2', '7000.00', '14000.00');
  await mkPayment(order2.id, branchA.id, fx.templateA, 'QRIS', '14000.00', fx.cashierA2 as number);

  // Order 3 — cashier A2: 2 pcs ITEM, 4000 CASH + 6000 piutang.
  const order3 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA,
    createdById: fx.cashierA2 as number,
    subtotal: 10000,
    paid: 4000,
    bb: 6000,
  });
  await mkLine(order3.id, branchA.id, fx.itemSvc as number, '2', '5000.00', '10000.00');
  await mkPayment(order3.id, branchA.id, fx.templateA, 'CASH', '4000.00', fx.cashierA2 as number);

  // Order 4 — VOIDED: 5 pcs ITEM paid 25000 CASH. Must appear in no column.
  const order4 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA,
    createdById: fx.cashierA1 as number,
    subtotal: 25000,
    paid: 25000,
    bb: 0,
    voided: true,
  });
  await mkLine(order4.id, branchA.id, fx.itemSvc as number, '5', '5000.00', '25000.00');
  await mkPayment(order4.id, branchA.id, fx.templateA, 'CASH', '25000.00', fx.cashierA1 as number);

  // Order 5 — cashier A1: branch A's PRIVATE service, 9000 CASH.
  const order5 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA,
    createdById: fx.cashierA1 as number,
    subtotal: 9000,
    paid: 9000,
    bb: 0,
  });
  await mkLine(order5.id, branchA.id, fx.privateSvcA as number, '1', '9000.00', '9000.00');
  await mkPayment(order5.id, branchA.id, fx.templateA, 'CASH', '9000.00', fx.cashierA1 as number);

  // Order 6 — cashier A2: a COIN top-up, 10000 CASH. Real money in the drawer,
  // but never a service column.
  const order6 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA,
    createdById: fx.cashierA2 as number,
    subtotal: 10000,
    paid: 10000,
    bb: 0,
  });
  await mkLine(order6.id, branchA.id, fx.coinSvc as number, '1', '10000.00', '10000.00');
  await mkPayment(order6.id, branchA.id, fx.templateA, 'CASH', '10000.00', fx.cashierA2 as number);

  // Expenses: one ACTIVE 5000 and one INACTIVE 7777, both today, branch A.
  await prisma.expense.create({
    data: {
      branchId: branchA.id,
      category: 'LISTRIK',
      amount: '5000.00',
      recordedBy: fx.adminA,
      recordedAt: new Date(),
      status: 'ACTIVE',
    },
  });
  await prisma.expense.create({
    data: {
      branchId: branchA.id,
      category: 'AIR',
      amount: '7777.00',
      recordedBy: fx.adminA,
      recordedAt: new Date(),
      status: 'INACTIVE',
    },
  });

  // Branch B: one nota using branch B's PRIVATE service — must never surface in
  // branch A's report.
  const orderB = await mkOrder({
    branchId: branchB.id,
    shiftId: fx.templateB,
    createdById: fx.adminB as number,
    subtotal: 11000,
    paid: 11000,
    bb: 0,
  });
  await mkLine(orderB.id, branchB.id, fx.privateSvcB as number, '1', '11000.00', '11000.00');
  await mkPayment(orderB.id, branchB.id, fx.templateB, 'CASH', '11000.00', fx.adminB as number);
}, 90_000);

/** Small helper so `mkOrder` stays readable. */
function code_daily(code: string, dailySeq: number): { code: string; dailySeq: number } {
  return { code, dailySeq };
}

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.expense.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleBranch, fx.roleAll].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 90_000);

interface RowShape {
  date: string;
  shiftId: number;
  branchId: number;
  cashierUserId: number;
  cashierName: string;
  cash: string;
  qris: string;
  receivable: string;
  orderCount: number;
  total: string;
  items: Record<string, { stok: number | null; jual: number; sisa: number | null; bb: number; qris: number; cash: number; jumlah: string }>;
  services: Record<string, { qty: number; jumlah: string }>;
}

interface ReportShape {
  branchId: number | null;
  branchName: string;
  from: string;
  to: string;
  itemServices: { id: number; name: string }[];
  services: { id: number; name: string }[];
  rows: RowShape[];
  groups: {
    date: string;
    shiftId: number;
    branchId: number;
    cashierRows: RowShape[];
    subtotal: {
      cash: string;
      qris: string;
      receivable: string;
      orderCount: number;
      expenses: string;
      total: string;
      items: Record<string, { stok: number | null; jual: number; sisa: number | null; bb: number; qris: number; cash: number; jumlah: string }>;
      services: Record<string, { qty: number; jumlah: string }>;
    };
  }[];
  grand: { cash: string; qris: string; receivable: string; orderCount: number; expenses: string; total: string };
}

async function fetchReport(token: string, branchHeader?: number): Promise<ReportShape> {
  const req = request(app)
    .get(`/api/reports/shift-recap-rows?from=${TODAY}&to=${TODAY}`)
    .set('Authorization', `Bearer ${token}`);
  if (branchHeader != null) req.set('X-Branch-Id', String(branchHeader));
  const res = await req;
  expect(res.status).toBe(200);
  return res.body.data as ReportShape;
}

// ────────────────────────────────────────────────────────────────────────────
// JSON twin
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/reports/shift-recap-rows', () => {
  it('returns one row per cashier with the right Cash/QRIS/Piutang/Nota', async () => {
    const token = await loginToken(email('adena'));
    const data = await fetchReport(token);

    expect(data.branchId).toBe(fx.branchA);
    expect(data.branchName).toContain('ShiftRep Branch A');
    expect(data.from).toBe(TODAY);

    const group = data.groups.find((g) => g.date === TODAY && g.shiftId === fx.templateA);
    expect(group).toBeDefined();
    // Union of nota creators (A1, A2) and money receivers (A1, A2) — two rows.
    expect(group?.cashierRows.length).toBe(2);

    const rowA1 = data.rows.find((row) => row.cashierUserId === fx.cashierA1);
    const rowA2 = data.rows.find((row) => row.cashierUserId === fx.cashierA2);
    expect(rowA1).toBeDefined();
    expect(rowA2).toBeDefined();

    // A1: 15000 (item, CASH) + 9000 (private service, CASH). The voided 25000
    // CASH is NOT here.
    expect(Number(rowA1?.cash)).toBe(24000);
    expect(Number(rowA1?.qris)).toBe(0);
    expect(Number(rowA1?.receivable)).toBe(0);
    // Notas written by A1: order 1, order 2 (paid by A2), order 5. Voided out.
    expect(rowA1?.orderCount).toBe(3);

    // A2: 4000 CASH + 10000 coin CASH, 14000 QRIS received from A1's nota,
    // 6000 piutang on her own nota.
    expect(Number(rowA2?.cash)).toBe(14000);
    expect(Number(rowA2?.qris)).toBe(14000);
    expect(Number(rowA2?.receivable)).toBe(6000);
    expect(rowA2?.orderCount).toBe(2);

    // The group SUBTOTAL is the sum of the cashier rows.
    expect(Number(group?.subtotal.cash)).toBe(38000);
    expect(Number(group?.subtotal.qris)).toBe(14000);
    expect(Number(group?.subtotal.receivable)).toBe(6000);
    expect(group?.subtotal.orderCount).toBe(5);
  }, 30_000);

  it('puts Expenses on the SUBTOTAL line only, from the branch ACTIVE expenses of the Jakarta date', async () => {
    const token = await loginToken(email('adena'));
    const data = await fetchReport(token);

    const group = data.groups.find((g) => g.date === TODAY && g.shiftId === fx.templateA);
    // 5000 ACTIVE; the 7777 INACTIVE row is excluded.
    expect(Number(group?.subtotal.expenses)).toBe(5000);
    // No cashier row carries an expenses figure at all — the shape has no such
    // field, and the sheet leaves the cell empty.
    for (const row of group?.cashierRows ?? []) {
      expect(Object.prototype.hasOwnProperty.call(row, 'expenses')).toBe(false);
    }
    expect(Number(data.grand.expenses)).toBe(5000);
  }, 30_000);

  it('excludes a voided order from every column', async () => {
    const token = await loginToken(email('adena'));
    const data = await fetchReport(token);

    const group = data.groups.find((g) => g.date === TODAY && g.shiftId === fx.templateA);
    const itemCell = group?.subtotal.items[String(fx.itemSvc)];

    // 3 + 2 pieces, NOT 3 + 2 + 5.
    expect(itemCell?.jual).toBe(5);
    expect(Number(itemCell?.jumlah)).toBe(25000);
    // The voided nota's 25000 CASH never reaches the drawer columns.
    expect(Number(group?.subtotal.cash)).toBe(38000);
    expect(group?.subtotal.orderCount).toBe(5);
    expect(Number(data.grand.cash)).toBe(38000);
  }, 30_000);

  it('carries the stock ITEM block and the non-stock SERVICE blocks', async () => {
    const token = await loginToken(email('adena'));
    const data = await fetchReport(token);

    // ITEM column present, opening shelf from the movement ladder.
    expect(data.itemServices.some((s) => s.id === fx.itemSvc)).toBe(true);
    // Service columns present: the global one and branch A's private one.
    expect(data.services.some((s) => s.id === fx.globalSvc)).toBe(true);
    expect(data.services.some((s) => s.id === fx.privateSvcA)).toBe(true);

    const group = data.groups.find((g) => g.date === TODAY && g.shiftId === fx.templateA);

    // ITEM: opening 20, sold 5, sisa 15. Proportional split of order 3
    // (2 pcs of a 10000 nota, 6000 piutang / 4000 cash) = 1.2 / 0.8 pieces.
    const item = group?.subtotal.items[String(fx.itemSvc)];
    expect(item?.stok).toBe(20);
    expect(item?.jual).toBe(5);
    expect(item?.sisa).toBe(15);
    expect(item?.bb).toBeCloseTo(1.2, 5);
    expect(item?.cash).toBeCloseTo(3.8, 5);
    expect(Number(item?.jumlah)).toBe(25000);

    // A cashier row carries Jual/Jumlah but NOT the shift-level Stok/Sisa.
    const rowA1 = data.rows.find((row) => row.cashierUserId === fx.cashierA1);
    expect(rowA1?.items[String(fx.itemSvc)].stok).toBeNull();
    expect(rowA1?.items[String(fx.itemSvc)].jual).toBe(3);
    expect(Number(rowA1?.items[String(fx.itemSvc)].jumlah)).toBe(15000);

    // SERVICE blocks: 2 KG of the global service on A1's row, 1 KG private.
    expect(rowA1?.services[String(fx.globalSvc)].qty).toBe(2);
    expect(Number(rowA1?.services[String(fx.globalSvc)].jumlah)).toBe(14000);
    expect(rowA1?.services[String(fx.privateSvcA)].qty).toBe(1);
    expect(Number(rowA1?.services[String(fx.privateSvcA)].jumlah)).toBe(9000);

    // TOTAL = item Jumlah + every service Jumlah on the row.
    expect(Number(rowA1?.total)).toBe(38000);
    const rowA2 = data.rows.find((row) => row.cashierUserId === fx.cashierA2);
    expect(Number(rowA2?.total)).toBe(10000);
    expect(Number(group?.subtotal.total)).toBe(48000);
    expect(Number(data.grand.total)).toBe(48000);
  }, 30_000);

  it('never turns the COIN top-up service into a column', async () => {
    const token = await loginToken(email('adena'));
    const data = await fetchReport(token);

    expect(data.services.some((s) => s.id === fx.coinSvc)).toBe(false);
    expect(data.services.some((s) => /tambah koin/i.test(s.name))).toBe(false);
    // Its money is still in the drawer (it is a real CASH receipt) …
    expect(Number(data.grand.cash)).toBe(38000);
    // … but it contributes nothing to any service block or to TOTAL.
    expect(Number(data.grand.total)).toBe(48000);
  }, 30_000);

  it("keeps branch B's private service and numbers out of branch A's report", async () => {
    const token = await loginToken(email('adenb'));
    const data = await fetchReport(token);

    expect(data.branchId).toBe(fx.branchB);
    expect(data.services.some((s) => s.id === fx.privateSvcB)).toBe(true);
    // Branch A's private service is NOT offered to branch B.
    expect(data.services.some((s) => s.id === fx.privateSvcA)).toBe(false);
    // And branch A's money is nowhere in it.
    expect(data.rows.every((row) => row.branchId === fx.branchB)).toBe(true);
    expect(Number(data.grand.cash)).toBe(11000);
    expect(Number(data.grand.total)).toBe(11000);
  }, 30_000);

  it('400s on a malformed or inverted range', async () => {
    const token = await loginToken(email('adena'));

    const bad = await request(app)
      .get(`/api/reports/shift-recap-rows?from=02-12-2026&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`);
    expect(bad.status).toBe(400);

    const inverted = await request(app)
      .get('/api/reports/shift-recap-rows?from=2026-12-04&to=2026-12-02')
      .set('Authorization', `Bearer ${token}`);
    expect(inverted.status).toBe(400);
  }, 30_000);

  it('consolidates every branch for an ALL-scoped caller with no branch selected', async () => {
    const token = await loginToken(email('pusat'));
    const data = await fetchReport(token);

    expect(data.branchId).toBeNull();
    expect(data.branchName).toBe('ALL BRANCHES');
    // Both branches' rows are present, each tagged with its own branch.
    expect(data.rows.some((row) => row.branchId === fx.branchA)).toBe(true);
    expect(data.rows.some((row) => row.branchId === fx.branchB)).toBe(true);
    // The header is the UNION of the branches' service lists …
    expect(data.services.some((s) => s.id === fx.privateSvcA)).toBe(true);
    expect(data.services.some((s) => s.id === fx.privateSvcB)).toBe(true);
    // … but a branch A row never fills branch B's private block.
    const rowA1 = data.rows.find((row) => row.branchId === fx.branchA && row.cashierUserId === fx.cashierA1);
    expect(rowA1?.services[String(fx.privateSvcB)]).toBeUndefined();

    // Same ALL-scoped caller pinned to branch A with X-Branch-Id.
    const pinned = await fetchReport(token, fx.branchA as number);
    expect(pinned.branchId).toBe(fx.branchA);
    expect(Number(pinned.grand.cash)).toBe(38000);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// Excel twin
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/reports/shift-recap/export', () => {
  it('downloads a real .xlsx workbook with the item and service blocks', async () => {
    const token = await loginToken(email('adena'));

    const res = await request(app)
      .get(`/api/reports/shift-recap/export?from=${TODAY}&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`)
      .parse((_res, callback) => {
        const chunks: Buffer[] = [];
        _res.on('data', (chunk: Buffer) => chunks.push(chunk));
        _res.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .buffer();

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const disposition = String(res.headers['content-disposition'] ?? '');
    expect(disposition).toContain('attachment');
    expect(disposition).toMatch(/shift-recap-.*\.xlsx/);

    const body = res.body as Buffer;
    expect(body.length).toBeGreaterThan(1000);
    // xlsx is a ZIP: magic bytes 'PK'.
    expect(body[0]).toBe(0x50);
    expect(body[1]).toBe(0x4b);

    // Read it back: the sheet exists and carries the expected header blocks.
    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(body as unknown as ArrayBuffer);
    const sheet = workbook.getWorksheet('Shift Recap');
    expect(sheet).toBeDefined();

    const headerRow = sheet!.getRow(2);
    const headers: string[] = [];
    for (let column = 1; column <= headerRow.cellCount; column += 1) {
      headers.push(String(headerRow.getCell(column).value ?? ''));
    }
    expect(headers.slice(0, 9)).toEqual([
      'Tgl',
      'Shift',
      'Branch',
      'Kasir',
      'Cash',
      'QRIS',
      'Piutang',
      'Nota',
      'Expenses',
    ]);
    expect(headers[headers.length - 1]).toBe('TOTAL');
    expect(headers).toContain(`ShiftRep Detergen A Stok`);
    expect(headers).toContain(`ShiftRep Detergen A Jumlah`);
    expect(headers).toContain(`ShiftRep Layanan Cuci Qty`);
    expect(headers).toContain(`ShiftRep Layanan Cuci Jumlah`);
    expect(headers).toContain(`ShiftRep Layanan SetrikaA Jumlah`);
    expect(headers.some((header) => /tambah koin/i.test(header))).toBe(false);

    // Title row is merged across every column.
    expect(String(sheet!.getCell(1, 1).value)).toContain('SHIFT RECAP - ShiftRep Branch A');
    // Frozen panes at row 2.
    const view = sheet!.views[0] as { state?: string; ySplit?: number };
    expect(view.state).toBe('frozen');
    expect(view.ySplit).toBe(2);

    // The SUBTOTAL line carries Expenses; the cashier rows leave it empty.
    const expensesColumn = headers.indexOf('Expenses') + 1;
    let subtotalRowNumber = 0;
    for (let row = 3; row <= sheet!.rowCount; row += 1) {
      if (String(sheet!.getCell(row, 1).value) === 'SUBTOTAL') {
        subtotalRowNumber = row;
        break;
      }
    }
    expect(subtotalRowNumber).toBeGreaterThan(0);
    expect(Number(sheet!.getCell(subtotalRowNumber, expensesColumn).value)).toBe(5000);
    // Rows 3 and 4 are the two cashier rows of the group.
    expect(sheet!.getCell(3, expensesColumn).value ?? null).toBeNull();
    expect(sheet!.getCell(4, expensesColumn).value ?? null).toBeNull();
    // Cashier row Cash values: A1 24000, A2 14000 (A1 sorts first by name).
    expect(Number(sheet!.getCell(3, 5).value)).toBe(24000);
    expect(Number(sheet!.getCell(4, 5).value)).toBe(14000);
    // The grand JUMLAH line is a SUM formula over the cashier rows.
    const grandRow = sheet!.rowCount;
    expect(String(sheet!.getCell(grandRow, 1).value)).toBe('JUMLAH');
    const cashFormula = sheet!.getCell(grandRow, 5).value as { formula?: string };
    expect(String(cashFormula.formula)).toBe('SUM(E3,E4)');
  }, 60_000);
});
