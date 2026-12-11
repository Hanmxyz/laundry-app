/**
 * Per-TRANSACTION "Rekap" sheet + `transactions` JSON twin — acceptance gate.
 *
 * The aggregate "Shift Recap" sheet is covered by shiftRecapReport.test.ts.
 * This file covers the OTHER sheet of the same export: one line per NOTA, the
 * owner's paper form, plus the `transactions` array the Android client reads
 * from `GET /api/reports/shift-recap-rows`.
 *
 * Fixture (branch A, two business dates so ORDERING is observable):
 *   DAY2 seq 1  — inserted FIRST on purpose: it must be listed LAST (1 load,
 *                 7000 CASH)                                    -> number 6
 *   DAY1 seq 1  — 1 saset + 2.5 kg, 25000 CASH                 -> number 1
 *   DAY1 seq 2  — 3 load, 21000 QRIS                           -> number 2
 *   DAY1 seq 3  — 2 pcs, 12000 CASH + 8000 BB                  -> number 3
 *   DAY1 seq 4  — CANCELLED/voided: 1 kg, 7000 CASH that must
 *                 contribute nothing to QRIS/CASH/BB            -> number 4
 *   DAY1 seq 5  — coin top-up (coin_movements JUAL) PLUS 2
 *                 saset of a normal service, 17000 CASH        -> number 5
 *   branch B    — 1 nota that must never surface in branch A's rows
 *   an ACTIVE FULL_SERVICE with ZERO sales in range: it must NOT earn a column
 *   (regression guard for the 47-columns-of-noise bug).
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
import { PrismaTransactionReportRepository } from '../data/db/transactionReportRepository';
import {
  GetTransactionReportUsecase,
  TransactionReport,
} from '../domain/reports/transactionReport';
import { addRekapSheet } from '../presentasion/http/transactionReportHandler';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'TxRep!Passw0rd';

/** Two fixed business dates, both in the past, so the sheet order is provable. */
const DAY1 = '2026-11-02';
const DAY2 = '2026-11-03';

const email = (label: string) => `txr.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleBranch: number;
  roleAll: number;
  cashierA: number;
  adminB: number;
  templateA: number;
  templateB: number;
  sasetSvc: number;
  pcsSvc: number;
  kgSvc: number;
  loadSvc: number;
  coinSvc: number;
  unsoldSvc: number;
  branchBSvc: number;
  orderDay2: number;
  orderVoided: number;
}

const fx: Partial<Fixtures> = {};

/** Report + sheet built once from the real repository/handler, then asserted. */
let report: TransactionReport;
let sheet: ExcelJS.Worksheet;

const shiftNameA = () => `Shift TXR A ${RUN}`;
const cashierName = () => `TxRep Kasir A ${RUN}`;

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const roleBranch = await prisma.role.create({
    data: { name: `ROLE-TXR-BRANCH-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleBranch = roleBranch.id;
  await prisma.roleMenuGrant.create({ data: { roleId: roleBranch.id, menu: 'reports', canRead: true } });

  const roleAll = await prisma.role.create({
    data: { name: `ROLE-TXR-ALL-${RUN}`, isSuper: false, scopeType: 'ALL', isSystem: false },
  });
  fx.roleAll = roleAll.id;
  await prisma.roleMenuGrant.create({ data: { roleId: roleAll.id, menu: 'reports', canRead: true } });

  const branchA = await prisma.branch.create({
    data: { code: `BR-TXR-A-${RUNU}`, name: `TxRep Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-TXR-B-${RUNU}`, name: `TxRep Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number | null, roleId: number, name: string) =>
    prisma.user.create({
      data: { name, email: email(label), password: passwordHash, status: 'ACTIVE', roleId, branchId },
    });

  fx.cashierA = (await mkUser('kasir1', branchA.id, roleBranch.id, cashierName())).id;
  fx.adminB = (await mkUser('adenb', branchB.id, roleBranch.id, `TxRep Admin B ${RUN}`)).id;
  // Central-office profile: ALL scope, no branch of its own.
  await mkUser('pusat', null, roleAll.id, `TxRep Pusat ${RUN}`);

  // All-day window so any nota written now lands inside the template.
  const allDay = {
    startTime: new Date('1970-01-01T00:00:00.000Z'),
    endTime: new Date('1970-01-01T23:59:00.000Z'),
  };
  fx.templateA = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchA.id, name: shiftNameA(), ...allDay, isActive: true },
    })
  ).id;
  fx.templateB = (
    await prisma.shiftTemplate.create({
      data: { branchId: branchB.id, name: `Shift TXR B ${RUN}`, ...allDay, isActive: true },
    })
  ).id;

  const mkService = (opts: {
    label: string;
    name: string;
    category: 'ITEM' | 'FULL_SERVICE' | 'EXPRESS' | 'SELF_SERVICE';
    unitType: 'KG' | 'LOAD' | 'SASET' | 'ITEM' | 'COIN';
    price: string;
    branchId?: number | null;
    isActive?: boolean;
    sortOrder?: number;
  }) =>
    prisma.service.create({
      data: {
        code: `TXR-${opts.label}-${RUNU}`,
        name: opts.name,
        category: opts.category,
        unitType: opts.unitType,
        price: opts.price,
        isActive: opts.isActive ?? true,
        tracksStock: false,
        branchId: opts.branchId ?? null,
        sortOrder: opts.sortOrder ?? 0,
      },
    });

  // One service per unit suffix, so the header mapping is fully exercised.
  fx.pcsSvc = (
    await mkService({ label: 'BED', name: `TxRep Bed Cover ${RUN}`, category: 'ITEM', unitType: 'ITEM', price: '10000.00' })
  ).id;
  fx.sasetSvc = (
    await mkService({ label: 'SABUN', name: `TxRep Sabun ${RUN}`, category: 'ITEM', unitType: 'SASET', price: '7500.00' })
  ).id;
  fx.kgSvc = (
    await mkService({
      label: 'CKL',
      name: `TxRep Cuci Kering Lipat ${RUN}`,
      category: 'FULL_SERVICE',
      unitType: 'KG',
      price: '7000.00',
    })
  ).id;
  fx.loadSvc = (
    await mkService({
      label: 'CUCI',
      name: `TxRep Cuci Saja ${RUN}`,
      category: 'SELF_SERVICE',
      unitType: 'LOAD',
      price: '7000.00',
    })
  ).id;
  // The coin top-up is a WALLET credit: unitType COIN keeps it out of the
  // service columns and in the fixed TAMBAH KOIN column. A negative sortOrder
  // pins THIS row as the branch's coin header so the assertion is deterministic
  // on a database that already ships a global "Tambah Koin" service.
  fx.coinSvc = (
    await mkService({
      label: 'KOIN',
      name: `TxRep Tambah Koin ${RUN}`,
      category: 'SELF_SERVICE',
      unitType: 'COIN',
      price: '10000.00',
      sortOrder: -1,
    })
  ).id;
  // ACTIVE, no sales in range: must never earn a column.
  fx.unsoldSvc = (
    await mkService({
      label: 'SEPI',
      name: `TxRep Layanan Sepi ${RUN}`,
      category: 'FULL_SERVICE',
      unitType: 'KG',
      price: '8000.00',
    })
  ).id;
  fx.branchBSvc = (
    await mkService({
      label: 'BRANCHB',
      name: `TxRep Layanan B ${RUN}`,
      category: 'SELF_SERVICE',
      unitType: 'KG',
      price: '9000.00',
      branchId: branchB.id,
    })
  ).id;

  const businessDate = (day: string) => new Date(`${day}T00:00:00.000Z`);

  const mkOrder = async (opts: {
    branchId: number;
    shiftId: number;
    day: string;
    dailySeq: number;
    customerName: string;
    createdById: number;
    subtotal: number;
    paid: number;
    bb: number;
    status?: 'RECEIVED' | 'CANCELLED';
    voidedAt?: Date | null;
  }) =>
    prisma.order.create({
      data: {
        branchId: opts.branchId,
        code: `IST-${opts.day.replaceAll('-', '')}-${String(opts.dailySeq).padStart(3, '0')}-${RUNU}`,
        dailySeq: opts.dailySeq,
        businessDate: businessDate(opts.day),
        shiftId: opts.shiftId,
        customerName: opts.customerName,
        status: opts.status ?? 'RECEIVED',
        subtotal: opts.subtotal.toFixed(2),
        total: opts.subtotal.toFixed(2),
        paidAmount: opts.paid.toFixed(2),
        bbAmount: opts.bb.toFixed(2),
        createdById: opts.createdById,
        voidedAt: opts.voidedAt ?? null,
      },
    });

  const mkLine = (
    orderId: number,
    branchId: number,
    serviceId: number,
    qty: string,
    unitPrice: string,
    subtotal: string
  ) =>
    prisma.orderItem.create({
      data: { branchId, orderId, serviceId, name: `Line ${serviceId}`, qty, unitPrice, subtotal },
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

  // ── Branch A ─────────────────────────────────────────────────────────────
  // Inserted FIRST, belongs to the LATER date: proves the sheet sorts by
  // (business_date, daily_seq) instead of insertion order.
  const orderDay2 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA as number,
    day: DAY2,
    dailySeq: 1,
    customerName: `TxRep Cust Day2 ${RUN}`,
    createdById: fx.cashierA as number,
    subtotal: 7000,
    paid: 7000,
    bb: 0,
  });
  fx.orderDay2 = orderDay2.id;
  await mkLine(orderDay2.id, branchA.id, fx.loadSvc as number, '1', '7000.00', '7000.00');
  await mkPayment(orderDay2.id, branchA.id, fx.templateA as number, 'CASH', '7000.00', fx.cashierA as number);

  // DAY1 #1 — 1 saset + 2.5 kg, fully paid CASH.
  const order1 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA as number,
    day: DAY1,
    dailySeq: 1,
    customerName: `TxRep Cust Satu ${RUN}`,
    createdById: fx.cashierA as number,
    subtotal: 25000,
    paid: 25000,
    bb: 0,
  });
  await mkLine(order1.id, branchA.id, fx.sasetSvc as number, '1', '7500.00', '7500.00');
  await mkLine(order1.id, branchA.id, fx.kgSvc as number, '2.5', '7000.00', '17500.00');
  await mkPayment(order1.id, branchA.id, fx.templateA as number, 'CASH', '25000.00', fx.cashierA as number);

  // DAY1 #2 — 3 load, QRIS.
  const order2 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA as number,
    day: DAY1,
    dailySeq: 2,
    customerName: `TxRep Cust Dua ${RUN}`,
    createdById: fx.cashierA as number,
    subtotal: 21000,
    paid: 21000,
    bb: 0,
  });
  await mkLine(order2.id, branchA.id, fx.loadSvc as number, '3', '7000.00', '21000.00');
  await mkPayment(order2.id, branchA.id, fx.templateA as number, 'QRIS', '21000.00', fx.cashierA as number);

  // DAY1 #3 — 2 pcs, part paid: 12000 CASH + 8000 piutang (BB).
  const order3 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA as number,
    day: DAY1,
    dailySeq: 3,
    customerName: `TxRep Cust Tiga ${RUN}`,
    createdById: fx.cashierA as number,
    subtotal: 20000,
    paid: 12000,
    bb: 8000,
  });
  await mkLine(order3.id, branchA.id, fx.pcsSvc as number, '2', '10000.00', '20000.00');
  await mkPayment(order3.id, branchA.id, fx.templateA as number, 'CASH', '12000.00', fx.cashierA as number);

  // DAY1 #4 — VOIDED: listed and struck through, but its 7000 CASH is gone.
  const orderVoided = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA as number,
    day: DAY1,
    dailySeq: 4,
    customerName: `TxRep Cust Void ${RUN}`,
    createdById: fx.cashierA as number,
    subtotal: 7000,
    paid: 7000,
    bb: 0,
    status: 'CANCELLED',
    voidedAt: new Date(),
  });
  fx.orderVoided = orderVoided.id;
  await mkLine(orderVoided.id, branchA.id, fx.kgSvc as number, '1', '7000.00', '7000.00');
  await mkPayment(orderVoided.id, branchA.id, fx.templateA as number, 'CASH', '7000.00', fx.cashierA as number);

  // DAY1 #5 — a coin top-up AND a normal line on the SAME nota: the coin comes
  // from the coin ledger, the saset from order_items. Different columns.
  const order5 = await mkOrder({
    branchId: branchA.id,
    shiftId: fx.templateA as number,
    day: DAY1,
    dailySeq: 5,
    customerName: `TxRep Cust Koin ${RUN}`,
    createdById: fx.cashierA as number,
    subtotal: 17000,
    paid: 17000,
    bb: 0,
  });
  await mkLine(order5.id, branchA.id, fx.coinSvc as number, '1', '10000.00', '10000.00');
  await mkLine(order5.id, branchA.id, fx.sasetSvc as number, '2', '3500.00', '7000.00');
  await mkPayment(order5.id, branchA.id, fx.templateA as number, 'CASH', '17000.00', fx.cashierA as number);
  await prisma.coinMovement.create({
    data: {
      branchId: branchA.id,
      type: 'JUAL',
      quantity: -1,
      orderId: order5.id,
      actorId: fx.cashierA as number,
      note: 'TxRep coin top-up',
    },
  });

  // ── Branch B ─────────────────────────────────────────────────────────────
  const orderB = await mkOrder({
    branchId: branchB.id,
    shiftId: fx.templateB as number,
    day: DAY1,
    dailySeq: 1,
    customerName: `TxRep Cust B ${RUN}`,
    createdById: fx.adminB as number,
    subtotal: 9000,
    paid: 9000,
    bb: 0,
  });
  await mkLine(orderB.id, branchB.id, fx.branchBSvc as number, '1', '9000.00', '9000.00');
  await mkPayment(orderB.id, branchB.id, fx.templateB as number, 'CASH', '9000.00', fx.adminB as number);

  // The sheet under test: real repository, real handler, no HTTP in between.
  const repository = new PrismaTransactionReportRepository();
  const built = await repository.computeTransactionReport(branchA.id, DAY1, DAY2);
  expect(built).not.toBeNull();
  report = built as TransactionReport;

  const workbook = new ExcelJS.Workbook();
  addRekapSheet(workbook, report);
  sheet = workbook.getWorksheet('Rekap') as ExcelJS.Worksheet;
  expect(sheet).toBeDefined();
}, 90_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.coinMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleBranch, fx.roleAll].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 90_000);

/** Read row 3 (the header row) as plain strings, up to the last written cell. */
function headerRowValues(): string[] {
  const row = sheet.getRow(3);
  const values: string[] = [];
  for (let column = 1; column <= row.cellCount; column += 1) {
    values.push(String(row.getCell(column).value ?? ''));
  }
  return values;
}

/** 1-based column index of a header, or 0 when absent. */
function columnOf(header: string): number {
  return headerRowValues().indexOf(header) + 1;
}

/** The money columns always trail the table: QRIS | CASH | BB. */
const moneyColumn = (label: 'QRIS' | 'CASH' | 'BB'): number => columnOf(label);

// ────────────────────────────────────────────────────────────────────────────
// Rekap sheet, built straight from the repository + handler
// ────────────────────────────────────────────────────────────────────────────
describe('Rekap sheet (per-nota rows)', () => {
  it('lists one row per nota ordered by business_date then daily_seq, numbered 1..N', () => {
    // Six notas in range for branch A: the voided one included.
    expect(report.rows.length).toBe(6);
    expect(report.rows.map((row) => row.number)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(report.rows.map((row) => row.date)).toEqual([DAY1, DAY1, DAY1, DAY1, DAY1, DAY2]);

    // The DAY2 nota was INSERTED FIRST and is listed LAST — ordering comes from
    // the data, not from insertion order.
    expect(report.rows[5].customer).toBe(`TxRep Cust Day2 ${RUN}`);
    expect(report.rows[0].customer).toBe(`TxRep Cust Satu ${RUN}`);
    expect(report.rows[5].shiftName).toBe(shiftNameA());
    expect(report.rows[0].staff).toBe(cashierName());

    // …and the sheet carries the same order, with the running number in column A.
    const dataRows = [4, 5, 6, 7, 8, 9];
    expect(dataRows.map((row) => sheet.getCell(row, 1).value)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(dataRows.map((row) => String(sheet.getCell(row, 2).value))).toEqual([
      DAY1,
      DAY1,
      DAY1,
      DAY1,
      DAY1,
      DAY2,
    ]);
    expect(String(sheet.getCell(4, 5).value)).toBe(`TxRep Cust Satu ${RUN}`);
    expect(String(sheet.getCell(9, 5).value)).toBe(`TxRep Cust Day2 ${RUN}`);
    // Row 3 is the header; the first nota sits directly under it.
    expect(String(sheet.getCell(3, 1).value)).toBe('No.');
  }, 30_000);

  it('keeps a cancelled nota as a struck-through row that contributes no money', () => {
    const voidedRow = report.rows.find((row) => row.customer === `TxRep Cust Void ${RUN}`);
    expect(voidedRow).toBeDefined();
    expect(voidedRow?.status).toBe('CANCELLED');
    expect(voidedRow?.voided).toBe(true);
    // The goods still left the shelf, so the quantity stays on the line…
    expect(voidedRow?.quantities[fx.kgSvc as number]).toBe(1);
    // …but the money went back with the void.
    expect(Number(voidedRow?.qris)).toBe(0);
    expect(Number(voidedRow?.cash)).toBe(0);
    expect(Number(voidedRow?.bb)).toBe(0);

    // Sheet: the row is present (number 4), struck through, money cells 0.
    const rowNumber = 4 + ((voidedRow?.number ?? 1) - 1);
    expect(sheet.getCell(rowNumber, 1).value).toBe(4);
    for (let column = 1; column <= 13; column += 1) {
      expect(sheet.getCell(rowNumber, column).font?.strike).toBe(true);
    }
    expect(Number(sheet.getCell(rowNumber, moneyColumn('QRIS')).value)).toBe(0);
    expect(Number(sheet.getCell(rowNumber, moneyColumn('CASH')).value)).toBe(0);
    expect(Number(sheet.getCell(rowNumber, moneyColumn('BB')).value)).toBe(0);

    // A live row is NOT struck through.
    expect(sheet.getCell(4, 1).font?.strike ?? false).toBe(false);

    // And the voided cash is absent from the column totals.
    expect(Number(report.totals.cash)).toBe(61000);
    expect(Number(report.totals.qris)).toBe(21000);
    expect(Number(report.totals.bb)).toBe(8000);
  }, 30_000);

  it('feeds Tambah Koin from coin_movements JUAL, not from an order_item', () => {
    const coinRow = report.rows.find((row) => row.customer === `TxRep Cust Koin ${RUN}`);
    expect(coinRow).toBeDefined();
    // The same nota sold 2 saset AND topped up 1 coin.
    expect(coinRow?.quantities[fx.sasetSvc as number]).toBe(2);
    expect(coinRow?.coins).toBe(1);

    // The COIN service never becomes a service column of its own.
    expect(report.columns.some((column) => column.id === fx.coinSvc)).toBe(false);
    expect(report.coinHeader).toBe(`TxRep Tambah Koin ${RUN} (koin)`);

    // Two DIFFERENT columns on the sheet: saset quantity vs coin quantity.
    const sasetColumn = columnOf(`TxRep Sabun ${RUN} (saset)`);
    const coinColumn = columnOf(`TxRep Tambah Koin ${RUN} (koin)`);
    expect(sasetColumn).toBeGreaterThan(5);
    expect(coinColumn).toBeGreaterThan(5);
    expect(sasetColumn).not.toBe(coinColumn);

    const sheetRow = 4 + ((coinRow?.number ?? 1) - 1);
    expect(Number(sheet.getCell(sheetRow, sasetColumn).value)).toBe(2);
    expect(Number(sheet.getCell(sheetRow, coinColumn).value)).toBe(1);
    // Its cash is real drawer money and lands in CASH.
    expect(Number(sheet.getCell(sheetRow, moneyColumn('CASH')).value)).toBe(17000);
  }, 30_000);

  it('does not give a column to a service with no sales in the requested range', () => {
    // The service exists and is ACTIVE — the report still must not print it.
    expect(fx.unsoldSvc).toBeDefined();
    const unsoldName = `TxRep Layanan Sepi ${RUN}`;
    expect(report.columns.some((column) => column.id === fx.unsoldSvc)).toBe(false);

    const headers = headerRowValues();
    expect(headers.some((header) => header.includes(unsoldName))).toBe(false);
    expect(String(sheet.getCell(3, 1).value)).not.toContain(unsoldName);
    // Every header of row 3, joined, is the strongest form of "appears nowhere".
    expect(headers.join(' | ')).not.toContain(unsoldName);
  }, 30_000);

  it('prints the five lead columns, one column per SOLD service with its unit suffix, then QRIS/CASH/BB', () => {
    const headers = headerRowValues();

    expect(headers.slice(0, 5)).toEqual(['No.', 'TANGGAL', 'SHIFT', 'STAFF', 'CUSTOMER']);
    // POTONG: garment count column, inserted after CUSTOMER (inside the
    // KETERANGAN band). Sorted by group label then name: AKSESORIS (ITEM)
    // before FULL SERVICE before SELF SERVICE.
    expect(headers[5]).toBe('POTONG');
    expect(headers.slice(6, 10)).toEqual([
      `TxRep Bed Cover ${RUN} (pcs)`,
      `TxRep Sabun ${RUN} (saset)`,
      `TxRep Cuci Kering Lipat ${RUN} (kg)`,
      `TxRep Cuci Saja ${RUN} (load)`,
    ]);
    // The fixed coin column, with the COIN -> koin mapping.
    expect(headers[10]).toBe(`TxRep Tambah Koin ${RUN} (koin)`);
    expect(headers.slice(-3)).toEqual(['QRIS', 'CASH', 'BB']);
    expect(headers.length).toBe(14);

    // Unit suffix mapping asserted on the column models themselves.
    const unitByService = new Map(report.columns.map((column) => [column.id, column.unitLabel]));
    expect(unitByService.get(fx.kgSvc as number)).toBe('kg');
    expect(unitByService.get(fx.loadSvc as number)).toBe('load');
    expect(unitByService.get(fx.sasetSvc as number)).toBe('saset');
    expect(unitByService.get(fx.pcsSvc as number)).toBe('pcs');
    expect(report.coinHeader?.endsWith('(koin)')).toBe(true);

    // Group headers on row 2 run-length over the same columns: KETERANGAN now
    // spans the five lead columns PLUS POTONG (cols 1-6), so the first band
    // starts one column later than it did before the garment count column.
    expect(String(sheet.getCell(2, 1).value)).toBe('KETERANGAN');
    expect(String(sheet.getCell(2, 7).value)).toBe('AKSESORIS');
    expect(String(sheet.getCell(2, 9).value)).toBe('FULL SERVICE');
    expect(String(sheet.getCell(2, 10).value)).toBe('SELF SERVICE');
    expect(String(sheet.getCell(2, 12).value)).toBe('PEMBAYARAN');
  }, 30_000);

  it('writes the JUMLAH SUM formulas over the first .. last data row', () => {
    const totalRow = 4 + report.rows.length; // 10 with six notas
    expect(String(sheet.getCell(totalRow, 1).value)).toBe('JUMLAH');

    for (const [label, letter] of [
      ['QRIS', 'L'],
      ['CASH', 'M'],
      ['BB', 'N'],
    ] as const) {
      const cell = sheet.getCell(totalRow, moneyColumn(label)).value as { formula?: string };
      expect(cell.formula).toBe(`SUM(${letter}4:${letter}${totalRow - 1})`);
    }
    // First data row is 4, last is 9 — the range covers every nota and nothing
    // else (no header row, no JUMLAH row).
    expect(report.rows.length).toBe(6);
    expect(totalRow - 1).toBe(9);
  }, 30_000);

  it('never leaks a branch B nota into branch A rows, and vice versa', async () => {
    // Branch A's report: only its own six notas.
    expect(report.branchId).toBe(fx.branchA);
    expect(report.rows.some((row) => row.customer === `TxRep Cust B ${RUN}`)).toBe(false);
    expect(report.columns.some((column) => column.id === fx.branchBSvc)).toBe(false);

    // Branch B's report: exactly its one nota, none of branch A's.
    const repository = new PrismaTransactionReportRepository();
    const branchBReport = await repository.computeTransactionReport(fx.branchB as number, DAY1, DAY2);
    expect(branchBReport).not.toBeNull();
    expect(branchBReport?.branchId).toBe(fx.branchB);
    expect(branchBReport?.rows.length).toBe(1);
    expect(branchBReport?.rows[0].customer).toBe(`TxRep Cust B ${RUN}`);
    expect(branchBReport?.rows.some((row) => /TxRep Cust (Satu|Dua|Tiga|Void|Koin|Day2)/.test(row.customer))).toBe(
      false
    );
    // Branch A's services never appear as branch B columns.
    const branchAColumnIds = [fx.kgSvc, fx.loadSvc, fx.sasetSvc, fx.pcsSvc];
    expect(branchBReport?.columns.some((column) => branchAColumnIds.includes(column.id))).toBe(false);
    expect(Number(branchBReport?.totals.cash)).toBe(9000);
    expect(Number(branchBReport?.totals.qris)).toBe(0);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// Usecase layer (validation + consolidated mode)
// ────────────────────────────────────────────────────────────────────────────
describe('GetTransactionReportUsecase', () => {
  it('rejects a malformed or inverted range', async () => {
    const usecase = new GetTransactionReportUsecase(new PrismaTransactionReportRepository());
    const scope = { scopeType: 'BRANCH' as const, branchId: fx.branchA as number };

    await expect(usecase.execute('02-11-2026', DAY2, scope)).rejects.toThrow(/YYYY-MM-DD/);
    await expect(usecase.execute(DAY2, DAY1, scope)).rejects.toThrow(/must not be later/);
  }, 30_000);

  it('consolidates every branch when an ALL-scoped caller selects none', async () => {
    const usecase = new GetTransactionReportUsecase(new PrismaTransactionReportRepository());
    const consolidated = await usecase.execute(DAY1, DAY2, { scopeType: 'ALL', branchId: null });

    expect(consolidated.branchId).toBeNull();
    expect(consolidated.branchName).toBe('ALL BRANCHES');
    // Both fixtures' notas are present in the consolidated sheet…
    expect(consolidated.rows.some((row) => row.customer === `TxRep Cust Satu ${RUN}`)).toBe(true);
    expect(consolidated.rows.some((row) => row.customer === `TxRep Cust B ${RUN}`)).toBe(true);
    // …and the consolidated columns are the union of what was sold.
    expect(consolidated.columns.some((column) => column.id === fx.kgSvc)).toBe(true);
    expect(consolidated.columns.some((column) => column.id === fx.branchBSvc)).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// HTTP layer — the real Express route
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/reports/shift-recap/export', () => {
  it('streams a workbook whose FIRST sheet is Rekap and SECOND is Shift Recap', async () => {
    const token = await loginToken(email('kasir1'));

    const res = await request(app)
      .get(`/api/reports/shift-recap/export?from=${DAY1}&to=${DAY2}`)
      .set('Authorization', `Bearer ${token}`)
      .parse((_res, callback) => {
        const chunks: Buffer[] = [];
        _res.on('data', (chunk: Buffer) => chunks.push(chunk));
        _res.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .buffer();

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    expect(String(res.headers['content-disposition'] ?? '')).toMatch(/\.xlsx/);

    const body = res.body as Buffer;
    expect(body.length).toBeGreaterThan(1000);
    expect(body[0]).toBe(0x50); // 'P' — xlsx is a ZIP
    expect(body[1]).toBe(0x4b); // 'K'

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load(body as unknown as ArrayBuffer);

    // Sheet SET and ORDER: the paper form first, the aggregate second.
    expect(workbook.worksheets.map((worksheet) => worksheet.name)).toEqual(['Rekap', 'Shift Recap']);
    const rekap = workbook.getWorksheet('Rekap') as ExcelJS.Worksheet;
    expect(String(rekap.getCell(1, 1).value)).toBe(`LOUNDRY TXREP BRANCH A ${RUN}`.toUpperCase());

    // The serialized workbook still carries the per-nota rows and the formulas.
    expect(rekap.getCell(4, 1).value).toBe(1);
    expect(String(rekap.getCell(4, 2).value)).toBe(DAY1);
    const totalRow = 4 + 6;
    const cashTotal = rekap.getCell(totalRow, 12).value as { formula?: string };
    expect(cashTotal.formula).toBe('SUM(L4:L9)');
  }, 60_000);
});

describe('GET /api/reports/shift-recap-rows', () => {
  it('carries a transactions array mirroring the Rekap sheet, money as string, qty as number', async () => {
    const token = await loginToken(email('kasir1'));

    const res = await request(app)
      .get(`/api/reports/shift-recap-rows?from=${DAY1}&to=${DAY2}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const data = res.body.data as Record<string, unknown>;

    // Every key the payload had before is still there.
    for (const key of ['branchId', 'branchName', 'from', 'to', 'itemServices', 'services', 'rows', 'groups', 'grand']) {
      expect(Object.prototype.hasOwnProperty.call(data, key)).toBe(true);
    }
    expect(data.branchId).toBe(fx.branchA);
    expect(data.from).toBe(DAY1);
    expect(data.to).toBe(DAY2);

    const transactions = data.transactions as {
      number: number;
      date: string;
      shiftName: string;
      staff: string;
      customer: string;
      status: string;
      voided: boolean;
      quantities: Record<string, number>;
      coins: number;
      qris: string;
      cash: string;
      bb: string;
    }[];
    expect(Array.isArray(transactions)).toBe(true);
    // Same count as the sheet's data rows.
    expect(transactions.length).toBe(report.rows.length);
    expect(transactions.map((row) => row.number)).toEqual([1, 2, 3, 4, 5, 6]);

    // Money is a STRING with two decimals; quantities and coins are NUMBERS.
    for (const row of transactions) {
      for (const money of [row.qris, row.cash, row.bb]) {
        expect(typeof money).toBe('string');
        expect(money).toMatch(/^\d+\.\d{2}$/);
      }
      for (const qty of Object.values(row.quantities)) {
        expect(typeof qty).toBe('number');
      }
      expect(typeof row.coins).toBe('number');
      expect(typeof row.voided).toBe('boolean');
    }

    // Spot-check the same numbers the sheet prints.
    const first = transactions[0];
    expect(first.date).toBe(DAY1);
    expect(first.shiftName).toBe(shiftNameA());
    expect(first.staff).toBe(cashierName());
    expect(first.quantities[String(fx.kgSvc)]).toBe(2.5);
    expect(first.quantities[String(fx.sasetSvc)]).toBe(1);
    expect(Number(first.cash)).toBe(25000);

    const voided = transactions.find((row) => row.customer === `TxRep Cust Void ${RUN}`);
    expect(voided?.status).toBe('CANCELLED');
    expect(voided?.voided).toBe(true);
    expect(Number(voided?.cash)).toBe(0);

    const coin = transactions.find((row) => row.customer === `TxRep Cust Koin ${RUN}`);
    expect(coin?.coins).toBe(1);
    expect(coin?.quantities[String(fx.sasetSvc)]).toBe(2);
    expect(Number(coin?.cash)).toBe(17000);
  }, 30_000);
});
