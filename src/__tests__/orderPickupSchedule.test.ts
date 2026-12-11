/**
 * Pickup schedule on the nota header (orders.pickup_date + orders.pickup_slot).
 *
 * WHY THIS SUITE EXISTS
 *
 * When the cashier turns a cart into a nota, the shop promises the customer WHEN
 * the laundry will be ready: a calendar DAY plus a time-of-day WINDOW
 * (PAGI / SORE / MALAM). Both are printed on the nota so a reprint still shows
 * the promise, and both are HEADER snapshots — never derived from the lines.
 *
 * The assertions that matter:
 *
 *   * create with a pickupDate + pickupSlot -> both echoed back on create, on
 *     the detail read AND on the row in the database (the print contract);
 *   * create with neither -> both null, which is what every nota written before
 *     this feature carries, so the field is backward compatible;
 *   * half a promise is refused: a slot with no date and a date with no slot are
 *     each a 400 VALIDATION_ERROR;
 *   * a pickup date EARLIER than the nota business date is a 400 — the laundry
 *     cannot be collected before it was dropped off;
 *   * a malformed date (`2026-02-30`) and an unknown slot are each a 400.
 *
 * Fixtures are private (branch, role, user, shift template, service) and
 * removed in `afterAll`, children before parents, so the shared live
 * `laundry_db` is left exactly as it was found.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { pickupLabel } from '../domain/orders/pickupLabel';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'OrderPickup!Passw0rd';

const email = (label: string) => `op.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  user: number;
  template: number;
  service: number;
}

const fx: Partial<Fixtures> = {};

let token = '';

async function createOrder(body: Record<string, unknown>): Promise<request.Response> {
  return request(app).post('/api/orders').set('Authorization', `Bearer ${token}`).send(body);
}

/** Shift a `YYYY-MM-DD` string by whole days, staying on the UTC date anchor. */
function shiftDate(date: string, days: number): string {
  const parsed = new Date(`${date}T00:00:00.000Z`);
  parsed.setUTCDate(parsed.getUTCDate() + days);
  return parsed.toISOString().slice(0, 10);
}

/** The business date the server would stamp right now, read off a probe nota. */
async function currentBusinessDate(): Promise<string> {
  const probe = await createOrder({
    customerName: 'Pickup Date Probe',
    items: [{ serviceId: fx.service, qty: '1' }],
  });
  expect(probe.status).toBe(201);
  return probe.body.data.businessDate as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-OP-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  for (const menu of ['orders', 'payments', 'receivables'] as const) {
    await prisma.roleMenuGrant.create({
      data: {
        roleId: role.id,
        menu,
        canRead: true,
        canCreate: menu === 'orders' || menu === 'payments',
        canUpdate: menu === 'orders',
      },
    });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-OP-${RUNU}`, name: `Order Pickup Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  fx.user = (
    await prisma.user.create({
      data: {
        name: 'Order Pickup Kasir',
        email: email('kasir'),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    })
  ).id;

  // One all-day ACTIVE template, so every nota in this suite resolves a shift
  // regardless of the wall clock.
  fx.template = (
    await prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `Shift All Day ${RUN}`,
        startTime: new Date('1970-01-01T00:00:00.000Z'),
        endTime: new Date('1970-01-01T23:59:00.000Z'),
        isActive: true,
      },
    })
  ).id;

  fx.service = (
    await prisma.service.create({
      data: {
        code: `OP-KG-${RUNU}`,
        name: `Order Pickup Cuci ${RUN}`,
        category: 'SELF_SERVICE',
        unitType: 'KG',
        price: '7000.00',
        isActive: true,
      },
    })
  ).id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ email: email('kasir'), password: PASSWORD });

  expect(login.status).toBe(200);
  token = login.body.data.token as string;
}, 60_000);

afterAll(async () => {
  const branchIds = typeof fx.branch === 'number' ? [fx.branch] : [];

  // Children before parents — every FK here is ON DELETE RESTRICT.
  await prisma.coinMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.paymentAllocation.deleteMany({ where: { payment: { branchId: { in: branchIds } } } });
  await prisma.payment.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.orderItem.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.order.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.stockMovement.deleteMany({ where: { branchId: { in: branchIds } } });
  await prisma.shiftTemplate.deleteMany({ where: { branchId: { in: branchIds } } });

  await prisma.service.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = typeof fx.role === 'number' ? [fx.role] : [];
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

/**
 * Indonesian month abbreviation the nota prints, indexed from 1. Shared by the
 * API assertions so a new expectation never hard-codes a month: the suite runs
 * on whatever business date the server stamps, which rolls over at midnight
 * Jakarta.
 */
const MONTH_ABBR = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
];

describe('order pickup schedule', () => {
  it('stores pickupDate + pickupSlot and returns them from create, detail and the row', async () => {
    const businessDate = await currentBusinessDate();
    const pickupDate = shiftDate(businessDate, 1);

    // Derived from the same `YYYY-MM-DD` the API was sent, so the expectation
    // does not hard-code a month: the suite runs on whatever business date the
    // server stamps, which rolls over at midnight Jakarta.
    const [expectedMonthIndex, expectedDay] = pickupDate.slice(5).split('-');
    const expectedMonth = MONTH_ABBR[Number(expectedMonthIndex) - 1];

    const res = await createOrder({
      customerName: 'Pickup Tomorrow Sore',
      pickupDate,
      pickupSlot: 'SORE',
      items: [{ serviceId: fx.service, qty: '2.5' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.pickupDate).toBe(pickupDate);
    expect(res.body.data.pickupSlot).toBe('SORE');
    // No hour was promised, so the third element of the triple stays null and
    // the label prints only the window.
    expect(res.body.data.pickupTime).toBeNull();

    // The nota prints `Diambil : ` + pickupLabel, so the server must hand over
    // the finished text. `14 Des, Sore` — Indonesian month, slot spelled for
    // paper, no hour: the promise is a window, not a clock time.
    expect(res.body.data.pickupLabel).toBe(`${expectedDay} ${expectedMonth}, Sore`);

    const orderId = res.body.data.id as number;

    const detail = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.data.pickupDate).toBe(pickupDate);
    expect(detail.body.data.pickupSlot).toBe('SORE');
    expect(detail.body.data.pickupLabel).toBe(res.body.data.pickupLabel);

    // The reprint route is the one that actually feeds the printer for a nota
    // pulled from history, so the label has to survive there too.
    const receipt = await request(app)
      .get(`/api/orders/${orderId}/receipt`)
      .set('Authorization', `Bearer ${token}`);

    expect(receipt.status).toBe(200);
    expect(receipt.body.data.order.pickupLabel).toBe(res.body.data.pickupLabel);
    expect(receipt.body.data.order.pickupSlot).toBe('SORE');

    // The HISTORY LIST is what the kasir scrolls after closing a nota, so the
    // promise has to travel with the row there too — not only on create and
    // detail. A list built from a narrow `select` would silently drop the pair
    // and the printed reprint would lose its schedule, so this is asserted on
    // the real endpoint rather than trusted to the mapper.
    const list = await request(app)
      .get('/api/orders?page=1&limit=50')
      .set('Authorization', `Bearer ${token}`);

    expect(list.status).toBe(200);
    const listed = list.body.data.find((row: Record<string, unknown>) => row.id === orderId);
    expect(listed).toBeDefined();
    expect(listed.pickupDate).toBe(pickupDate);
    expect(listed.pickupSlot).toBe('SORE');
    expect(listed.pickupLabel).toBe(res.body.data.pickupLabel);

    // A nota with no promise must still carry the KEYS, as nulls: the Android
    // adapter reads data.pickupDate unconditionally, so a missing key and an
    // explicit null are not interchangeable there.
    for (const row of list.body.data) {
      expect(row).toHaveProperty('pickupDate');
      expect(row).toHaveProperty('pickupSlot');
      expect(row).toHaveProperty('pickupTime');
      expect(row).toHaveProperty('pickupLabel');
    }

    // The promise really is on the order row, not merely echoed from the payload.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { pickupDate: true, pickupSlot: true },
    });
    expect(row.pickupDate?.toISOString().slice(0, 10)).toBe(pickupDate);
    expect(row.pickupSlot).toBe('SORE');
  }, 30_000);

  it('stores pickupTime with the schedule and prints it after the slot', async () => {
    const businessDate = await currentBusinessDate();
    const pickupDate = shiftDate(businessDate, 1);
    const [expectedMonthIndex, expectedDay] = pickupDate.slice(5).split('-');
    const expectedMonth = MONTH_ABBR[Number(expectedMonthIndex) - 1];

    const res = await createOrder({
      customerName: 'Pickup Tomorrow Sore 1530',
      pickupDate,
      pickupSlot: 'SORE',
      pickupTime: '15:30',
      items: [{ serviceId: fx.service, qty: '1.5' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.pickupTime).toBe('15:30');

    // The mockup the kasir works from prints `Diambil : 12 Des, Sore 15:30`, so
    // the hour has to arrive inside the finished print text — a device that
    // concatenated it itself would disagree with the reprint route.
    expect(res.body.data.pickupLabel).toBe(`${expectedDay} ${expectedMonth}, Sore 15:30`);

    const orderId = res.body.data.id as number;

    const detail = await request(app)
      .get(`/api/orders/${orderId}`)
      .set('Authorization', `Bearer ${token}`);

    expect(detail.status).toBe(200);
    expect(detail.body.data.pickupTime).toBe('15:30');
    expect(detail.body.data.pickupLabel).toBe(res.body.data.pickupLabel);

    // A reprint pulled from history reads the same three columns, so the hour
    // must survive the receipt mapper too.
    const receipt = await request(app)
      .get(`/api/orders/${orderId}/receipt`)
      .set('Authorization', `Bearer ${token}`);

    expect(receipt.status).toBe(200);
    expect(receipt.body.data.order.pickupTime).toBe('15:30');
    expect(receipt.body.data.order.pickupLabel).toBe(res.body.data.pickupLabel);

    const list = await request(app)
      .get('/api/orders?page=1&limit=50')
      .set('Authorization', `Bearer ${token}`);

    expect(list.status).toBe(200);
    const listed = list.body.data.find((row: Record<string, unknown>) => row.id === orderId);
    expect(listed).toBeDefined();
    expect(listed.pickupTime).toBe('15:30');
    expect(listed.pickupLabel).toBe(res.body.data.pickupLabel);

    // The hour is a real TIME column, not a string that only lives in the
    // response. Prisma hands a TIME back as a Date anchored at 1970-01-01 UTC,
    // so the clock part is read off the UTC side — a local-time read would shift
    // 15:30 by the process offset and print the wrong hour.
    const row = await prisma.order.findUniqueOrThrow({
      where: { id: orderId },
      select: { pickupTime: true },
    });
    expect(row.pickupTime?.toISOString().slice(11, 16)).toBe('15:30');
  }, 30_000);

  it('accepts midnight and 23:59 as legitimate promised hours', async () => {
    const businessDate = await currentBusinessDate();
    const pickupDate = shiftDate(businessDate, 1);

    // The two ends of the clock: `00:00` catches an off-by-one that would reject
    // hour zero as falsy, and `23:59` catches a regex that stops at 23:00.
    for (const pickupTime of ['00:00', '23:59']) {
      const res = await createOrder({
        customerName: `Pickup At ${pickupTime}`,
        pickupDate,
        pickupSlot: 'MALAM',
        pickupTime,
        items: [{ serviceId: fx.service, qty: '1' }],
      });

      expect(res.status).toBe(201);
      expect(res.body.data.pickupTime).toBe(pickupTime);
      expect(res.body.data.pickupLabel).toContain(pickupTime);
    }
  }, 30_000);

  it('refuses a pickupTime with no date and slot to hang it on', async () => {
    const res = await createOrder({
      customerName: 'Pickup Hour Only',
      pickupTime: '15:30',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/pickupTime/);
  }, 30_000);

  it('refuses a pickupTime with a date but no slot', async () => {
    const businessDate = await currentBusinessDate();

    const res = await createOrder({
      customerName: 'Pickup Hour Date No Slot',
      pickupDate: shiftDate(businessDate, 1),
      pickupTime: '15:30',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    // The missing half of the pair is reported first: the schedule itself is
    // broken, so pointing at the hour would send the client to the wrong field.
    expect(String(res.body.error.message)).toMatch(/pickupSlot/);
  }, 30_000);

  it('refuses a malformed pickupTime', async () => {
    const businessDate = await currentBusinessDate();
    const pickupDate = shiftDate(businessDate, 1);

    // One wire shape means one parser on the device: no unpadded hour, no
    // seconds, no 24-hour overflow, no bare hour.
    for (const pickupTime of ['9:30', '15:30:00', '24:00', '15.30', '15']) {
      const res = await createOrder({
        customerName: `Pickup Bad Hour ${pickupTime}`,
        pickupDate,
        pickupSlot: 'SORE',
        pickupTime,
        items: [{ serviceId: fx.service, qty: '1' }],
      });

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(String(res.body.error.message)).toMatch(/pickupTime/);
    }
  }, 30_000);

  it('accepts a same-day pickup on the business date itself', async () => {
    const businessDate = await currentBusinessDate();

    const res = await createOrder({
      customerName: 'Pickup Same Day Pagi',
      pickupDate: businessDate,
      pickupSlot: 'PAGI',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.pickupDate).toBe(businessDate);
    expect(res.body.data.pickupSlot).toBe('PAGI');
  }, 30_000);

  it('leaves both null when the client promises no pickup', async () => {
    const res = await createOrder({
      customerName: 'Pickup Not Promised',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(201);
    expect(res.body.data.pickupDate).toBeNull();
    expect(res.body.data.pickupSlot).toBeNull();
    // No promise, no print text — the nota must not print a dangling
    // `Diambil : ` line with nothing after it.
    expect(res.body.data.pickupLabel).toBeNull();
  }, 30_000);

  it('refuses a pickupSlot with no pickupDate', async () => {
    const res = await createOrder({
      customerName: 'Pickup Slot Only',
      pickupSlot: 'MALAM',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/pickupDate/);
  }, 30_000);

  it('refuses a pickupDate with no pickupSlot', async () => {
    const businessDate = await currentBusinessDate();

    const res = await createOrder({
      customerName: 'Pickup Date Only',
      pickupDate: shiftDate(businessDate, 2),
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/pickupSlot/);
  }, 30_000);

  it('refuses a pickupDate earlier than the nota business date', async () => {
    const businessDate = await currentBusinessDate();

    const res = await createOrder({
      customerName: 'Pickup In The Past',
      pickupDate: shiftDate(businessDate, -1),
      pickupSlot: 'SORE',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/pickupDate/);
  }, 30_000);

  it('refuses a calendar date that does not exist', async () => {
    const res = await createOrder({
      customerName: 'Pickup Impossible Date',
      pickupDate: '2027-02-30',
      pickupSlot: 'PAGI',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/pickupDate/);
  }, 30_000);

  it('refuses a pickup date that is not YYYY-MM-DD', async () => {
    const res = await createOrder({
      customerName: 'Pickup Slashed Date',
      pickupDate: '12/12/2026',
      pickupSlot: 'PAGI',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/pickupDate/);
  }, 30_000);

  it('refuses an unknown pickupSlot', async () => {
    const businessDate = await currentBusinessDate();

    const res = await createOrder({
      customerName: 'Pickup Unknown Slot',
      pickupDate: shiftDate(businessDate, 1),
      pickupSlot: 'SIANG',
      items: [{ serviceId: fx.service, qty: '1' }],
    });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(String(res.body.error.message)).toMatch(/pickupSlot/);
  }, 30_000);
});

/**
 * The label is the only part of the pickup feature a CUSTOMER reads, so it is
 * pinned directly instead of only through a nota: a month off by one or a
 * zero-padded day (`04 Des`) would look wrong on paper while every API
 * assertion above still passed.
 */
describe('pickup label formatting', () => {
  it('spells the day without a leading zero and the month in Indonesian', () => {
    expect(pickupLabel('2026-12-04', 'SORE')).toBe('4 Des, Sore');
    expect(pickupLabel('2026-12-14', 'SORE')).toBe('14 Des, Sore');
  });

  it('maps both ends of the year correctly', () => {
    // January is index 0 and December index 11 — the classic off-by-one.
    expect(pickupLabel('2027-01-01', 'PAGI')).toBe('1 Jan, Pagi');
    expect(pickupLabel('2026-12-31', 'MALAM')).toBe('31 Des, Malam');
    // August is `Agu`, not `Ags` or `Aug`, matching the dashboard axis.
    expect(pickupLabel('2026-08-17', 'MALAM')).toBe('17 Agu, Malam');
  });

  it('title-cases the slot instead of printing the enum', () => {
    expect(pickupLabel('2026-12-14', 'PAGI')).toBe('14 Des, Pagi');
    expect(pickupLabel('2026-12-14', 'MALAM')).toBe('14 Des, Malam');
    // Never the shouting wire form.
    expect(pickupLabel('2026-12-14', 'SORE')).not.toContain('SORE');
  });

  it('prints the exact hour after the slot when one was promised', () => {
    expect(pickupLabel('2026-12-14', 'SORE', '15:30')).toBe('14 Des, Sore 15:30');
    expect(pickupLabel('2026-12-14', 'PAGI', '08:00')).toBe('14 Des, Pagi 08:00');
    // Exactly the mockup the kasir works from.
    expect(pickupLabel('2026-12-12', 'SORE', '15:30')).toBe('12 Des, Sore 15:30');
  });

  it('carries no clock time when the promise is only a window', () => {
    // Both spellings of "no hour agreed": the key omitted, and an explicit null.
    expect(pickupLabel('2026-12-14', 'SORE')).not.toMatch(/\d{1,2}:\d{2}/);
    expect(pickupLabel('2026-12-14', 'SORE', null)).toBe('14 Des, Sore');
    // An empty string must not leave a trailing space on the printed line.
    expect(pickupLabel('2026-12-14', 'SORE', '')).toBe('14 Des, Sore');
  });
});
