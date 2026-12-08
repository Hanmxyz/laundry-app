/**
 * The `?payment=` filter on GET /api/orders — the "Pending" tab of the nota list.
 *
 * WHY THIS SUITE EXISTS: `status` and `payment` are two different questions and
 * the list only answered the first one. A nota is `PICKED_UP` (the wash left the
 * shop) and still owed, or `DONE` and fully paid — so a screen that wants
 * "belum lunas" cannot express it with `?status=`. The filter added here reads
 * `orders.bb_amount`, the same persisted piutang the dashboard sums as
 * `receivable`, and NOT `order_items.settled_at`: 43 notas in the dev database
 * were written before per-item settlement existed, so their lines are still open
 * while `bb_amount` is 0 — an item-based filter would list them as pending and
 * send the cashier to collect money that was already in the drawer.
 *
 * The buckets are also required to be COMPLETE and DISJOINT for non-cancelled
 * notas (pending + paid = every live nota), and a CANCELLED nota is in neither:
 * the wash was voided, so nothing is owed and nothing was paid. That last rule is
 * the one a naive `bbAmount <= 0` would break, since a cancelled nota keeps its
 * balance.
 *
 * Fixtures are private (branch, role, user, shift template, customers, notas) and
 * removed in `afterAll`, children before parents because every FK is RESTRICT.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'OrderPending!Passw0rd';
const email = (label: string) => `opf.${label}.${RUN}@test.local`;

interface Fixtures {
  branch?: number;
  role?: number;
  user?: number;
  template?: number;
  customer?: number;
}

const fx: Partial<Fixtures> = {};
let token = '';
let seq = 0;

/** Ids of the notas this suite wrote, keyed by the state under test. */
const ids: { paid?: number; pending?: number; cancelled?: number; cancelledPending?: number } = {};

/**
 * Write one nota directly. The filter reads `bb_amount` only, so driving a full
 * POST /api/orders for each of the four states would add payment and settlement
 * surface to a test that is about a WHERE clause.
 */
async function writeNota(
  label: string,
  state: { status: 'PICKED_UP' | 'DONE' | 'CANCELLED'; bbAmount: string; voided?: boolean }
): Promise<number> {
  seq += 1;
  const total = '50000.00';
  const paid = (50000 - Number(state.bbAmount)).toFixed(2);

  const row = await prisma.order.create({
    data: {
      branchId: fx.branch!,
      code: `OPF-${label}-${RUNU}`,
      dailySeq: seq,
      businessDate: new Date('2026-11-02T00:00:00.000Z'),
      shiftId: fx.template!,
      customerId: fx.customer!,
      customerName: `OrderPending ${label} ${RUN}`,
      status: state.status,
      subtotal: total,
      discount: '0.00',
      total,
      paidAmount: paid,
      bbAmount: state.bbAmount,
      voidedAt: state.voided ? new Date('2026-11-02T10:00:00.000Z') : null,
    },
  });
  return row.id;
}

interface ListBody {
  data: { id: number; code: string; bbAmount: string; status: string }[];
  meta: { total: number; page: number; limit: number };
}

async function list(query: string): Promise<ListBody> {
  const res = await request(app)
    .get(`/api/orders?${query}`)
    .set('Authorization', `Bearer ${token}`);
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body as ListBody;
}

const codeOf = (id: number) => `OPF-${id === ids.paid ? 'PAID' : id === ids.pending ? 'OWED' : id === ids.cancelled ? 'VOID' : 'VOIDOWED'}-${RUNU}`;

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-OPF-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;
  await prisma.roleMenuGrant.create({
    data: { roleId: role.id, menu: 'orders', canRead: true },
  });

  const branch = await prisma.branch.create({
    data: { code: `BR-OPF-${RUNU}`, name: `OrderPending ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: `OrderPending Kasir`,
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  fx.template = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `OPF Shift ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  fx.customer = (
    await prisma.customer.create({
      data: { branchId: branch.id, code: `OPF-CUST-${RUNU}`, name: `OrderPending ${RUN}` },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('kasir'), password: PASSWORD });
  expect(login.status).toBe(200);
  token = login.body.data.token as string;

  ids.paid = await writeNota('PAID', { status: 'PICKED_UP', bbAmount: '0.00' });
  ids.pending = await writeNota('OWED', { status: 'DONE', bbAmount: '20000.00' });
  ids.cancelled = await writeNota('VOID', { status: 'CANCELLED', bbAmount: '15000.00', voided: true });
  ids.cancelledPending = await writeNota('VOIDOWED', { status: 'CANCELLED', bbAmount: '25000.00', voided: true });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branch].filter((id): id is number => typeof id === 'number');
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.customer.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.user.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: fx.role } });
  await prisma.role.deleteMany({ where: { id: fx.role } });
  await prisma.branch.deleteMany({ where: { id: { in: branchIds } } });
});

describe('GET /api/orders?payment=', () => {
  it('lists every nota by default, cancelled ones included', async () => {
    const body = await list('limit=100');
    const codes = body.data.map((row) => row.code);
    expect(codes).toEqual(
      expect.arrayContaining([codeOf(ids.paid!), codeOf(ids.pending!), codeOf(ids.cancelled!)])
    );
    expect(body.meta.total).toBe(4);
  });

  it('pending is the unpaid remainder, and only that', async () => {
    const body = await list('payment=pending&limit=100');
    expect(body.data.map((row) => row.id)).toEqual([ids.pending]);
    expect(body.meta.total).toBe(1);
  });

  it('paid is the settled remainder — a cancelled nota is not paid either', async () => {
    const body = await list('payment=paid&limit=100');
    expect(body.data.map((row) => row.id)).toEqual([ids.paid]);
    expect(body.meta.total).toBe(1);
  });

  it('the two buckets are complete and disjoint for live notas', async () => {
    const live = await list('limit=100');
    const pending = await list('payment=pending&limit=100');
    const paid = await list('payment=paid&limit=100');

    const cancelledCount = live.data.filter((row) => row.status === 'CANCELLED').length;
    expect(pending.meta.total + paid.meta.total + cancelledCount).toBe(live.meta.total);
  });

  it('payment=all is the same list as no filter at all', async () => {
    const plain = await list('limit=100');
    const explicit = await list('payment=all&limit=100');
    expect(explicit.data.map((row) => row.id)).toEqual(plain.data.map((row) => row.id));
  });

  it('combines with status instead of overriding it', async () => {
    // A piutang that was later cancelled: asked for by status, never by payment.
    const cancelled = await list('status=CANCELLED&limit=100');
    expect(cancelled.data.map((row) => row.id).sort()).toEqual(
      [ids.cancelled, ids.cancelledPending].sort()
    );

    // Explicitly asking for CANCELLED keeps the cancelled clause from hiding them.
    const cancelledPending = await list('status=CANCELLED&payment=pending&limit=100');
    expect(cancelledPending.data.map((row) => row.id).sort()).toEqual(
      [ids.cancelled, ids.cancelledPending].sort()
    );

    const donePending = await list('status=DONE&payment=pending&limit=100');
    expect(donePending.data.map((row) => row.id)).toEqual([ids.pending]);
  });

  it('refuses an unknown value instead of silently listing everything', async () => {
    const res = await request(app)
      .get('/api/orders?payment=pendingg')
      .set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(400);
    expect(res.body.error.message).toContain('payment must be one of all, pending, paid');
  });
});
