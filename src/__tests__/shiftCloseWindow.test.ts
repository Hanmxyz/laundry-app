/**
 * Close-TIMING acceptance gate (POST /api/shift-closures and /auto).
 *
 * The rules under test:
 *   * a close is only accepted once the shift window has ENDED — closing while
 *     the window still contains `now` is 409 'has not ended',
 *   * inside the grace after `endAt` the close is punctual (`late === false`);
 *     at or past it the close still succeeds but is flagged `late === true`,
 *     with NO upper bound (three days late is 201),
 *   * the grace length comes from the TEMPLATE (`closeGraceMinutes`), not from a
 *     module constant — the same 30-minute delay is punctual on one window and
 *     late on another,
 *   * a midnight-crossing window resolves `endAt` on the FOLLOWING calendar
 *     day, so its grace window is measured from the real end, not from the
 *     date the shift was filed under,
 *   * a manual close REQUIRES `physicalCash` (400 without it) and records
 *     `settledAt` + `late`,
 *   * an auto close settles nothing: `settledAt`, `late`, `physicalCash` and
 *     `variance` all come back NULL,
 *   * a PENDING void request still blocks the close (409, nothing written).
 *
 * Every window here is computed from the Jakarta clock at fixture time. Fixed
 * hours (a hardcoded "07:00-15:00") would only be correct for part of the day,
 * and the whole point of the rule is that it depends on the wall clock.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import { jakartaBusinessDate, jakartaMinutesOfDay } from '../domain/shared/jakarta';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'ClsWin!Passw0rd';

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

const NOW = new Date();
const MINUTE_OF_DAY = jakartaMinutesOfDay(NOW);
const TODAY = jakartaBusinessDate(NOW);

/** `minutes` after midnight -> `HH:MM`. */
const hhmm = (minutes: number): string =>
  `${String(Math.floor(minutes / 60)).padStart(2, '0')}:${String(minutes % 60).padStart(2, '0')}`;

/** The Jakarta calendar date one day before `date` (`YYYY-MM-DD`). */
const dayBefore = (date: string): string =>
  jakartaBusinessDate(new Date(new Date(`${date}T00:00:00.000Z`).getTime() - DAY_MS));

/** The Jakarta calendar date one day after `date` (`YYYY-MM-DD`). */
const dayAfter = (date: string): string =>
  jakartaBusinessDate(new Date(new Date(`${date}T00:00:00.000Z`).getTime() + DAY_MS));

/**
 * A window that ENDED `agoMinutes` minutes ago, filed under the business date
 * it ended on. It opens at 00:00, so the window is never a crossing one — the
 * crossing case below is built separately, on purpose.
 */
function endedWindow(agoMinutes: number): { businessDate: string; startTime: string; endTime: string } {
  const endInstant = new Date(NOW.getTime() - agoMinutes * MINUTE_MS);
  return {
    businessDate: jakartaBusinessDate(endInstant),
    startTime: '00:00',
    endTime: hhmm(jakartaMinutesOfDay(endInstant)),
  };
}

/**
 * A midnight-CROSSING window that ended `agoMinutes` minutes ago.
 *
 * A crossing window (`start > end`) always finishes on the day AFTER the date
 * it is filed under, at the minute-of-day of `end`. So the business date is
 * the day before the instant we want it to end on, and `start` is pinned at
 * 23:59 — the only minute that is greater than any `end` — which makes the
 * duration `end + 1` minutes.
 *
 * `end` can never be 23:59 in a crossing window (nothing on the clock is
 * greater than it), so in that one minute of the day the target instant is
 * nudged one minute further back. Still well inside the grace window, so the
 * expectation (`late === false`) is unaffected.
 */
function crossingEndedWindow(agoMinutes: number): { businessDate: string; startTime: string; endTime: string } {
  let endInstant = new Date(NOW.getTime() - agoMinutes * MINUTE_MS);
  let endMinute = jakartaMinutesOfDay(endInstant);
  if (endMinute >= 1439) {
    endInstant = new Date(endInstant.getTime() - MINUTE_MS);
    endMinute = jakartaMinutesOfDay(endInstant);
  }
  return {
    businessDate: dayBefore(jakartaBusinessDate(endInstant)),
    startTime: '23:59',
    endTime: hhmm(endMinute),
  };
}

/**
 * A window that still CONTAINS `now`, kept inside the calendar day.
 *
 * The naive `now ± 30` version crosses midnight whenever the suite runs
 * between 23:30 and 00:00. A CROSSING window filed under today already has an
 * occurrence that ENDED (at 00:0x today), so `assertCloseAllowed` accepts the
 * close immediately and this test — the one that proves a mid-shift close is
 * refused — starts asserting 201 against its own 409. Clamping the window to
 * the day keeps the property under test true at every hour, including the last
 * half hour before midnight.
 */
function openWindow(): { businessDate: string; startTime: string; endTime: string } {
  const LAST_MINUTE = 23 * 60 + 59;
  const start = Math.max(0, Math.min(MINUTE_OF_DAY - 30, LAST_MINUTE - 60));
  const end = Math.min(LAST_MINUTE, start + 60);
  return {
    businessDate: TODAY,
    startTime: hhmm(start),
    endTime: hhmm(end),
  };
}

const GRACE = endedWindow(30);
const LATE = endedWindow(90);
const OLD = endedWindow(3 * 1440);
const CROSSING = crossingEndedWindow(30);
const OPEN = openWindow();

const email = (label: string) => `cw.${label}.${RUN}@test.local`;

interface Fixtures {
  branch: number;
  role: number;
  kasir: number;
  owner: number;
  /** Window containing `now` — a close must be refused. */
  templateOpen: number;
  /** Ended 30 min ago — punctual close. */
  templateGrace: number;
  /** Ended 90 min ago — allowed, flagged late. */
  templateLate: number;
  /** Ended 3 days ago — still allowed, flagged late (no upper bound). */
  templateOld: number;
  /** Midnight-crossing, ended 30 min ago — punctual close. */
  templateCrossing: number;
  /** Same crossing window, closed with the calendar date instead of the start date. */
  templateCrossingNaive: number;
  /** Ended 30 min ago; used only for the missing-drawer-count 400. */
  templateNoCash: number;
  /** Ended 30 min ago, carrying a PENDING void. */
  templateBlocked: number;
  /** Ended 30 min ago; used only for the auto close. */
  templateAuto: number;
  /** Ended 30 min ago with a 0-minute grace — punctual only, so it is late. */
  templateNoGrace: number;
  /** Ended 90 min ago with a 4-hour grace — comfortably on time. */
  templateWideGrace: number;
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

  const role = await prisma.role.create({
    data: { name: `ROLE-CW-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;
  for (const [menu, flags] of [
    ['orders', { canRead: true, canCreate: true }],
    ['payments', { canRead: true, canCreate: true }],
    ['shiftTemplates', { canRead: true }],
    ['voidRequests', { canRead: true, canCreate: true }],
    ['shiftClosures', { canRead: true, canCreate: true }],
    ['reports', { canRead: true }],
  ] as const) {
    await prisma.roleMenuGrant.create({ data: { roleId: role.id, menu, ...flags } });
  }

  const branch = await prisma.branch.create({
    data: { code: `BR-CW-${RUNU}`, name: `CloseWindow Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  const mkUser = (label: string) =>
    prisma.user.create({
      data: {
        name: `CloseWindow ${label}`,
        email: email(label),
        password: passwordHash,
        status: 'ACTIVE',
        roleId: role.id,
        branchId: branch.id,
      },
    });

  fx.kasir = (await mkUser('kasir')).id;
  fx.owner = (await mkUser('owner')).id;

  const mkTemplate = (label: string, window: { startTime: string; endTime: string }, closeGraceMinutes?: number) =>
    prisma.shiftTemplate.create({
      data: {
        branchId: branch.id,
        name: `CloseWindow ${label} ${RUN}`,
        startTime: new Date(`1970-01-01T${window.startTime}:00.000Z`),
        endTime: new Date(`1970-01-01T${window.endTime}:00.000Z`),
        ...(closeGraceMinutes !== undefined ? { closeGraceMinutes } : {}),
        isActive: true,
      },
    });

  fx.templateOpen = (await mkTemplate('open', OPEN)).id;
  fx.templateGrace = (await mkTemplate('grace', GRACE)).id;
  fx.templateLate = (await mkTemplate('late', LATE)).id;
  fx.templateOld = (await mkTemplate('old', OLD)).id;
  fx.templateCrossing = (await mkTemplate('crossing', CROSSING)).id;
  fx.templateCrossingNaive = (await mkTemplate('crossingnaive', CROSSING)).id;
  fx.templateNoCash = (await mkTemplate('nocash', GRACE)).id;
  fx.templateBlocked = (await mkTemplate('blocked', GRACE)).id;
  fx.templateAuto = (await mkTemplate('auto', GRACE)).id;
  fx.templateNoGrace = (await mkTemplate('nograce', GRACE, 0)).id;
  fx.templateWideGrace = (await mkTemplate('widegrace', LATE, 240)).id;

  // An order in the BLOCKED shift with a PENDING void request — a shift with an
  // unresolved void cannot be frozen.
  const orderBlocked = await prisma.order.create({
    data: {
      branchId: branch.id,
      code: `IST-${GRACE.businessDate.replaceAll('-', '')}-901`,
      dailySeq: 901,
      businessDate: new Date(`${GRACE.businessDate}T00:00:00.000Z`),
      shiftId: fx.templateBlocked,
      customerName: 'CloseWindow Blocked Cust',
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
      shiftId: fx.templateBlocked,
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
      reason: 'Salah input nota',
      requestedBy: fx.kasir as number,
      decision: 'PENDING',
    },
  });
}, 60_000);

afterAll(async () => {
  const branchIds = [fx.branch].filter((id): id is number => typeof id === 'number');

  // Closures BEFORE orders: the FK from shift_closures to the branch is
  // RESTRICT, and the orders below reference the same shift templates.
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

const postClose = (token: string, body: Record<string, unknown>) =>
  request(app).post('/api/shift-closures').set('Authorization', `Bearer ${token}`).send(body);

describe('POST /api/shift-closures — close window', () => {
  it("409 'has not ended' while the window still contains now", async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: OPEN.businessDate,
      shiftTemplateId: fx.templateOpen,
      physicalCash: '0.00',
    });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/has not ended/);
    // The message has to say when a close becomes possible, or the operator
    // can only retry blindly.
    expect(String(res.body.error.message)).toContain(OPEN.endTime);

    // Nothing was written.
    const closure = await prisma.shiftClosure.findFirst({
      where: { branchId: fx.branch, shiftTemplateId: fx.templateOpen },
    });
    expect(closure).toBeNull();
  }, 30_000);

  it('accepts a close 30 min after the window end and records it as on time', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: GRACE.businessDate,
      shiftTemplateId: fx.templateGrace,
      physicalCash: '0.00',
    });

    expect(res.status).toBe(201);
    const data = res.body.data;
    expect(data.shiftTemplateId).toBe(fx.templateGrace);
    // Settled: the drawer was counted, and that count was inside the grace.
    expect(data.settled).toBe(true);
    expect(typeof data.settledAt).toBe('string');
    expect(data.late).toBe(false);
    // The snapshot is still server-recomputed, and variance is real money.
    expect(Number(data.physicalCash)).toBe(0);
    expect(Number(data.variance)).toBe(0);
  }, 30_000);

  it('accepts a close 90 min after the window end, flagged late', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: LATE.businessDate,
      shiftTemplateId: fx.templateLate,
      physicalCash: '0.00',
    });

    expect(res.status).toBe(201);
    expect(res.body.data.late).toBe(true);
    expect(res.body.data.settled).toBe(true);
  }, 30_000);

  it('reads the grace from the TEMPLATE: a 0-minute grace makes a 30-min close late', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: GRACE.businessDate,
      shiftTemplateId: fx.templateNoGrace,
      physicalCash: '0.00',
    });

    // Same 30-minute delay the punctual case above accepts, but this window
    // allows no tolerance at all. If the grace were still a module constant the
    // two cases would agree, which is exactly the bug this covers.
    expect(res.status).toBe(201);
    expect(res.body.data.late).toBe(true);
  }, 30_000);

  it('reads the grace from the TEMPLATE: a 4-hour grace makes a 90-min close on time', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: LATE.businessDate,
      shiftTemplateId: fx.templateWideGrace,
      physicalCash: '0.00',
    });

    // 90 minutes after the end is `late` on the default 60-minute grace and on
    // time here — a long window can afford the handover the short one cannot.
    expect(res.status).toBe(201);
    expect(res.body.data.late).toBe(false);
  }, 30_000);

  it('accepts a close three days after the window end — lateness is reported, never refused', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: OLD.businessDate,
      shiftTemplateId: fx.templateOld,
      physicalCash: '0.00',
    });

    expect(res.status).toBe(201);
    expect(res.body.data.late).toBe(true);
    expect(res.body.data.businessDate).toBe(OLD.businessDate);
  }, 30_000);

  it('measures the grace of a midnight-crossing shift from its real end, not the date it is filed under', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: CROSSING.businessDate,
      shiftTemplateId: fx.templateCrossing,
      physicalCash: '0.00',
    });

    expect(res.status).toBe(201);
    const data = res.body.data;
    // Filed under the PREVIOUS date: the window started at 23:59 that day.
    expect(data.businessDate).toBe(CROSSING.businessDate);
    expect(data.shiftName).toContain('crossing');
    // ... yet the close is punctual, because the window only just ended.
    expect(data.late).toBe(false);
    expect(data.settled).toBe(true);
  }, 30_000);

  it('re-dates a post-midnight close of a crossing shift to the date the window OPENED', async () => {
    const token = await loginToken(email('kasir'));

    // What a client that only knows "today" sends: the calendar date it is
    // standing on, which for a shift that opened yesterday is one day too late.
    // Its window has not even opened, so trusting it would dead-end the close
    // with "has not ended" for a shift that visibly ended half an hour ago.
    const calendarDate = dayAfter(CROSSING.businessDate);

    const res = await postClose(token, {
      businessDate: calendarDate,
      shiftTemplateId: fx.templateCrossingNaive,
      physicalCash: '0.00',
    });

    expect(res.status).toBe(201);
    const data = res.body.data;
    // Filed under the OPENING date, and the response says so — the client never
    // has to guess which day the closure landed on.
    expect(data.businessDate).toBe(CROSSING.businessDate);
    expect(data.late).toBe(false);
    expect(data.settled).toBe(true);

    // One row, on the right date: the re-dating is not a second closure.
    const rows = await prisma.shiftClosure.findMany({
      where: { branchId: fx.branch, shiftTemplateId: fx.templateCrossingNaive },
    });
    expect(rows).toHaveLength(1);
    expect(rows[0].businessDate.toISOString().slice(0, 10)).toBe(CROSSING.businessDate);
  }, 30_000);

  it('rejects a manual close without physicalCash (400) — the drawer count is the point', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: GRACE.businessDate,
      shiftTemplateId: fx.templateNoCash,
    });

    expect(res.status).toBe(400);
    const closure = await prisma.shiftClosure.findFirst({
      where: { branchId: fx.branch, shiftTemplateId: fx.templateNoCash },
    });
    expect(closure).toBeNull();
  }, 30_000);

  it('409 when a PENDING void request blocks the shift', async () => {
    const token = await loginToken(email('kasir'));

    const res = await postClose(token, {
      businessDate: GRACE.businessDate,
      shiftTemplateId: fx.templateBlocked,
      physicalCash: '9000.00',
    });

    expect(res.status).toBe(409);
    expect(String(res.body.error.message)).toMatch(/Pending void request blocks the close/);
    const closure = await prisma.shiftClosure.findFirst({
      where: { branchId: fx.branch, shiftTemplateId: fx.templateBlocked },
    });
    expect(closure).toBeNull();
  }, 30_000);
});

describe('POST /api/shift-closures/auto — settles nothing', () => {
  it('freezes the recap but leaves the settlement columns NULL', async () => {
    const token = await loginToken(email('kasir'));

    const res = await request(app)
      .post('/api/shift-closures/auto')
      .set('Authorization', `Bearer ${token}`)
      .send({ businessDate: GRACE.businessDate, shiftTemplateId: fx.templateAuto });

    expect(res.status).toBe(201);
    const data = res.body.data;
    // Closed, but not settled: the last staff member clocking out is not a
    // drawer count, so there is nothing to be on time or late about.
    expect(data.settled).toBe(false);
    expect(data.settledAt).toBeNull();
    expect(data.late).toBeNull();
    expect(data.physicalCash).toBeNull();
    expect(data.variance).toBeNull();
    // The snapshot itself is still frozen.
    expect(typeof data.snapshot).toBe('object');

    // And the NULL survives the round trip through the database.
    const row = await prisma.shiftClosure.findFirst({
      where: { branchId: fx.branch, shiftTemplateId: fx.templateAuto },
    });
    expect(row?.settledAt).toBeNull();
    expect(row?.late).toBeNull();
  }, 30_000);
});
