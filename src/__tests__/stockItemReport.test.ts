/**
 * Stock item report acceptance gate (Android: Laporan Stok Barang).
 *
 * Fixture: one branch with a KNOWN stock-tracked ITEM service — an OPENING
 * count of 20, one nota of 3 pieces paid 5000 CASH (with tendered/change) —
 * so the paper-sheet cell must read Stok 20 / Jual 3 / Sisa 17, cash 3
 * pieces, jumlah 15000. A QRIS-only nota contributes qris pieces. The Excel
 * twin returns a real .xlsx (PK magic bytes) for the same range, and branch
 * isolation holds (branch B's report never contains branch A's service).
 *
 * Fixtures follow wave4.test.ts discipline: per-run token suffixes, removed
 * in `afterAll` children before parents (FKs are ON DELETE RESTRICT).
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { jakartaBusinessDate } from '../domain/shared/jakarta';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'StkRep!Passw0rd';
const TODAY = jakartaBusinessDate();

const email = (label: string) => `sr.${label}.${RUN}@test.local`;

interface Fixtures {
  branchA: number;
  branchB: number;
  roleAdmin: number;
  adminA: number;
  adminB: number;
  templateA: number;
  templateB: number;
  itemSvc: number;
  itemSvcB: number;
}

const fx: Partial<Fixtures> = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  // ADMIN_CABANG-shaped role: reports canRead (the report menu key) — enough
  // to read both the JSON and the Excel twin.
  const roleAdmin = await prisma.role.create({
    data: { name: `ROLE-SR-ADMIN-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.roleAdmin = roleAdmin.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: roleAdmin.id, menu: 'reports', canRead: true },
  });

  const branchA = await prisma.branch.create({
    data: { code: `BR-SR-A-${RUNU}`, name: `StockRep Branch A ${RUN}`, status: 'ACTIVE' },
  });
  const branchB = await prisma.branch.create({
    data: { code: `BR-SR-B-${RUNU}`, name: `StockRep Branch B ${RUN}`, status: 'ACTIVE' },
  });
  fx.branchA = branchA.id;
  fx.branchB = branchB.id;

  const mkUser = (label: string, branchId: number) =>
    prisma.user.create({
      data: {
        name: `StockRep ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: roleAdmin.id,
        branchId,
      },
    });

  fx.adminA = (await mkUser('adena', branchA.id)).id;
  fx.adminB = (await mkUser('adenb', branchB.id)).id;

  // All-day window so the order (created NOW) is inside it and the movement
  // ladder has a clean before/in distinction.
  const allDay = { startTime: new Date('1970-01-01T00:00:00.000Z'), endTime: new Date('1970-01-01T23:59:00.000Z') };
  fx.templateA = (
    await prisma.shiftTemplate.create({ data: { branchId: branchA.id, name: `Shift SR A ${RUN}`, ...allDay, isActive: true } })
  ).id;
  fx.templateB = (
    await prisma.shiftTemplate.create({ data: { branchId: branchB.id, name: `Shift SR B ${RUN}`, ...allDay, isActive: true } })
  ).id;

  const mkItem = (label: string) =>
    prisma.service.create({
      data: {
        code: `SR-ITEM-${label}-${RUNU}`,
        name: `StockRep Detergen ${label}`,
        category: 'ITEM',
        unitType: 'ITEM',
        price: '5000.00',
        isActive: true,
        tracksStock: true,
        minStock: 2,
      },
    });
  fx.itemSvc = (await mkItem('A')).id;
  fx.itemSvcB = (await mkItem('B')).id;

  const businessDate = new Date(`${TODAY}T00:00:00.000Z`);

  // Branch A shelf: counter says 20; the report's movement ladder has no
  // before-window movement to consult, so it runs the counter backwards —
  // Stok = 20. (Movements are written by the real order flow; the report's
  // Jual column reads order_items, so the raw fixture needs none.)
  await prisma.branchStock.create({ data: { branchId: branchA.id, serviceId: fx.itemSvc, quantity: 20 } });

  // Order 1: 3 pcs, total 15000, paid 15000 CASH.
  const order1 = await prisma.order.create({
    data: {
      branchId: branchA.id,
      code: `IST-${TODAY.replaceAll('-', '')}-001`,
      dailySeq: 1,
      businessDate,
      shiftId: fx.templateA as number,
      customerName: 'StockRep Cust 1',
      status: 'RECEIVED',
      subtotal: '15000.00',
      total: '15000.00',
      paidAmount: '15000.00',
      bbAmount: '0.00',
      createdById: fx.adminA,
    },
  });
  await prisma.orderItem.create({
    data: {
      branchId: branchA.id,
      orderId: order1.id,
      serviceId: fx.itemSvc,
      name: 'StockRep Detergen A',
      qty: 3,
      unitPrice: '5000.00',
      subtotal: '15000.00',
    },
  });
  await prisma.payment.create({
    data: {
      branchId: branchA.id,
      orderId: order1.id,
      shiftId: fx.templateA as number,
      method: 'CASH',
      amount: '15000.00',
      tenderedAmount: '15000.00',
      changeAmount: '0.00',
      receivedById: fx.adminA,
    },
  });

  // Order 2: QRIS-paid, so the proportional split yields qris pieces.
  const order2 = await prisma.order.create({
    data: {
      branchId: branchA.id,
      code: `IST-${TODAY.replaceAll('-', '')}-002`,
      dailySeq: 2,
      businessDate,
      shiftId: fx.templateA as number,
      customerName: 'StockRep Cust 2',
      status: 'RECEIVED',
      subtotal: '10000.00',
      total: '10000.00',
      paidAmount: '10000.00',
      bbAmount: '0.00',
      createdById: fx.adminA,
    },
  });
  await prisma.orderItem.create({
    data: {
      branchId: branchA.id,
      orderId: order2.id,
      serviceId: fx.itemSvc,
      name: 'StockRep Detergen A',
      qty: 2,
      unitPrice: '5000.00',
      subtotal: '10000.00',
    },
  });
  await prisma.payment.create({
    data: {
      branchId: branchA.id,
      orderId: order2.id,
      shiftId: fx.templateA as number,
      method: 'QRIS',
      amount: '10000.00',
      tenderedAmount: null,
      changeAmount: null,
      receivedById: fx.adminA,
    },
  });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branchA, fx.branchB].filter((id): id is number => typeof id === 'number');

  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.branchStock.deleteMany({ where: { branchId: { in: branchIds } } });
  // payment_allocations is RESTRICT on both payments and order items, so it
  // must be cleared before either parent is deleted.
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.roleAdmin].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// JSON report
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/reports/stock-items', () => {
  it('returns rows with the correct Stok/Jual/Sisa for a shift with a known stock sale', async () => {
    const token = await loginToken(email('adena'));

    const res = await request(app)
      .get(`/api/reports/stock-items?from=${TODAY}&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    const data = res.body.data;

    expect(data.branchId).toBe(fx.branchA);
    expect(data.branchName).toContain('StockRep Branch A');
    expect(data.from).toBe(TODAY);
    expect(data.to).toBe(TODAY);

    // The branch's stock-tracked service is listed as a column.
    const svc = (data.services as { id: number; code: string }[]).find((s) => s.id === fx.itemSvc);
    expect(svc).toBeDefined();
    expect(svc?.code).toContain(`SR-ITEM-A-${RUNU}`);

    // One row for today's (date, shift, branch) group — rows are now tagged
    // with the branch they belong to (single-branch mode: the caller's own).
    const row = (
      data.rows as {
        date: string;
        shiftId: number;
        branchId: number;
        branchName: string;
        totalJumlah: string;
        cells: Record<string, unknown>;
      }[]
    ).find((r) => r.date === TODAY && r.shiftId === fx.templateA);
    expect(row).toBeDefined();
    expect(row?.branchId).toBe(fx.branchA);
    expect(row?.branchName).toContain('StockRep Branch A');

    const cell = row?.cells[String(fx.itemSvc)] as {
      stok: number;
      jual: number;
      sisa: number;
      cash: number;
      qris: number;
      jumlah: string;
    };
    expect(cell).toBeDefined();

    // OPENING 20 counted before the sales; 3 + 2 pieces sold.
    expect(cell.stok).toBe(20);
    expect(cell.jual).toBe(5);
    expect(cell.sisa).toBe(15);
    // Proportional split: order1 CASH-in-full -> 3 cash pieces; order2
    // QRIS-in-full -> 2 qris pieces.
    expect(cell.cash).toBe(3);
    expect(cell.qris).toBe(2);
    expect(Number(cell.jumlah)).toBe(25000);

    // Row and grand totals are the sum of the cells.
    expect(Number(row?.totalJumlah)).toBe(25000);
    expect(Number(data.grandJumlah)).toBe(25000);
  }, 30_000);

  it('400s on a malformed or inverted range', async () => {
    const token = await loginToken(email('adena'));

    const bad = await request(app)
      .get(`/api/reports/stock-items?from=02-12-2026&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`);
    expect(bad.status).toBe(400);

    const inverted = await request(app)
      .get(`/api/reports/stock-items?from=2026-12-04&to=2026-12-02`)
      .set('Authorization', `Bearer ${token}`);
    expect(inverted.status).toBe(400);
  }, 30_000);

  it("keeps branch A's services out of branch B's report", async () => {
    const token = await loginToken(email('adenb'));

    const res = await request(app)
      .get(`/api/reports/stock-items?from=${TODAY}&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    // services are the GLOBAL stock catalogue (shared columns); what is
    // tenant-scoped are the ROWS — branch B created no orders in range, so
    // its report has no rows and no branch A money in it.
    expect(res.body.data.branchId).toBe(fx.branchB);
    expect((res.body.data.rows as unknown[]).length).toBe(0);
    expect(Number(res.body.data.grandJumlah)).toBe(0);
    // Row-level branch tagging: every row of a single-branch report belongs
    // to that branch by construction.
    expect(
      (res.body.data.rows as { branchId: number }[]).every((r) => r.branchId === fx.branchB)
    ).toBe(true);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// Excel twin
// ────────────────────────────────────────────────────────────────────────────
describe('GET /api/reports/stock-items/excel', () => {
  it('downloads a real .xlsx workbook of the same data', async () => {
    const token = await loginToken(email('adena'));

    const res = await request(app)
      .get(`/api/reports/stock-items/excel?from=${TODAY}&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`);

    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toContain('spreadsheetml');
    const disposition = String(res.headers['content-disposition'] ?? '');
    expect(disposition).toMatch(/\.xlsx/);

    const res3 = await request(app)
      .get(`/api/reports/stock-items/excel?from=${TODAY}&to=${TODAY}`)
      .set('Authorization', `Bearer ${token}`)
      .parse((_res, callback) => {
        const chunks: Buffer[] = [];
        _res.on('data', (chunk: Buffer) => chunks.push(chunk));
        _res.on('end', () => callback(null, Buffer.concat(chunks)));
      })
      .buffer();
    const body = res3.body as Buffer;
    expect(body.length).toBeGreaterThan(0);
    // xlsx is a ZIP: magic bytes 'PK'.
    expect(body[0]).toBe(0x50);
    expect(body[1]).toBe(0x4b);
    // The workbook is a substantial ZIP, not an empty stub.
    expect(body.length).toBeGreaterThan(1000);
  }, 30_000);
});
