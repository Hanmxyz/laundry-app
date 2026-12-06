/**
 * The `joinedAt` WINDOW — a hire date is a plan, not a record.
 *
 * The rule this suite pins down replaced a one-sided ceiling ("no future hire
 * date"), which refused a perfectly ordinary case: a cashier entered into the
 * system the week before their first shift. The rule is now a window,
 * `[2000-01-01, today + 180 days]`, compared at UTC DAY precision because the
 * column is `@db.Date`.
 *
 * Two layers implement that window — the Zod schema and the usecase — and the
 * only way they cannot drift is a shared module, so both are exercised here:
 *   * HTTP, through the real Express app and the real MySQL database, proves the
 *     WIRING (a 400 from either layer is still a 400 to the client);
 *   * direct calls into `isJoinedAtWithinWindow` prove the BOUNDARIES, with a
 *     fixed `now` so the assertions do not move with the clock.
 *
 * Fixtures follow phase3b.test.ts: every row carries a per-run token and is
 * deleted in `afterAll`, so the suite neither depends on nor pollutes the
 * seeded data.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';
import {
  JOINED_AT_MAX_DAYS_AHEAD,
  JOINED_AT_MIN_ISO,
  isJoinedAtWithinWindow,
  joinedAtMaxTime,
  joinedAtMinTime,
  startOfUtcDay,
} from '../domain/employees/joinedAt';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
const RUNU = RUN.toUpperCase();
const PASSWORD = 'JoinedAt!Passw0rd';

const email = (label: string) => `jat.${label}.${RUN}@test.local`;
const empCode = (label: string) => `JAT-${label}-${RUNU}`;

/** A UTC calendar day, `offsetDays` away from today, as `YYYY-MM-DD`. */
function utcDay(offsetDays: number): string {
  return new Date(Date.now() + offsetDays * 86_400_000).toISOString().slice(0, 10);
}

const fx: { branch?: number; role?: number; user?: number } = {};

async function loginToken(userEmail: string): Promise<string> {
  const res = await request(app).post('/api/auth/login').send({ email: userEmail, password: PASSWORD });
  expect(res.status).toBe(200);
  return res.body.data.token as string;
}

beforeAll(async () => {
  const passwordHash = await bcrypt.hash(PASSWORD, 4); // low rounds: fixtures only

  const branch = await prisma.branch.create({
    data: { code: `BR-JAT-${RUNU}`, name: `JoinedAt Branch ${RUN}`, status: 'ACTIVE' },
  });
  fx.branch = branch.id;

  const role = await prisma.role.create({
    data: { name: `ROLE-JAT-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });
  fx.role = role.id;

  await prisma.roleMenuGrant.create({
    data: {
      roleId: role.id,
      menu: 'employees',
      canRead: true,
      canCreate: true,
      canUpdate: true,
      canDelete: true,
    },
  });

  const user = await prisma.user.create({
    data: {
      name: `JoinedAt Admin ${RUN}`,
      email: email('admin'),
      password: passwordHash,
      status: 'ACTIVE',
      roleId: role.id,
      branchId: branch.id,
    },
  });
  fx.user = user.id;
}, 60_000);

afterAll(async () => {
  // Every employee this suite created carries RUNU in its code — including the
  // ones a rejected request never wrote, which simply match nothing.
  await prisma.employee.deleteMany({ where: { code: { contains: RUNU } } });
  await prisma.user.deleteMany({ where: { email: { contains: RUN } } });

  const roleIds = [fx.role].filter((id): id is number => typeof id === 'number');
  await prisma.roleMenuGrant.deleteMany({ where: { roleId: { in: roleIds } } });
  await prisma.role.deleteMany({ where: { name: { contains: RUN } } });
  await prisma.branch.deleteMany({ where: { code: { contains: RUNU } } });

  await prisma.$disconnect();
}, 60_000);

// ────────────────────────────────────────────────────────────────────────────
// 1. The shared window, at its exact boundaries (fixed clock)
// ────────────────────────────────────────────────────────────────────────────
describe('isJoinedAtWithinWindow — the boundaries, with a fixed now', () => {
  // A fixed instant, deliberately mid-day and mid-month so an off-by-one in the
  // day floor shows up: 2026-06-15 + 180 days = 2026-12-12.
  const NOW = new Date('2026-06-15T13:45:00.000Z');
  const day = (offset: number) => new Date(startOfUtcDay(NOW) + offset * 86_400_000);

  it('accepts exactly today + 180 days', () => {
    expect(day(JOINED_AT_MAX_DAYS_AHEAD).toISOString().slice(0, 10)).toBe('2026-12-12');
    expect(isJoinedAtWithinWindow(day(JOINED_AT_MAX_DAYS_AHEAD), NOW)).toBe(true);
  });

  it('rejects today + 181 days', () => {
    expect(isJoinedAtWithinWindow(day(JOINED_AT_MAX_DAYS_AHEAD + 1), NOW)).toBe(false);
  });

  it('accepts the earliest plausible day and rejects the day before it', () => {
    expect(isJoinedAtWithinWindow(new Date(`${JOINED_AT_MIN_ISO}T00:00:00.000Z`), NOW)).toBe(true);
    expect(isJoinedAtWithinWindow(new Date('1999-12-31T00:00:00.000Z'), NOW)).toBe(false);
  });

  it('ignores the hours on the value — the column is DATE precision', () => {
    // 23:59 on the last acceptable day is still that day.
    expect(isJoinedAtWithinWindow(new Date('2026-12-12T23:59:59.000Z'), NOW)).toBe(true);
    // ...and 00:01 on the first unacceptable one is already outside.
    expect(isJoinedAtWithinWindow(new Date('2026-12-13T00:01:00.000Z'), NOW)).toBe(false);
  });

  it('derives its limits from the same constants it documents', () => {
    expect(joinedAtMinTime()).toBe(Date.parse(`${JOINED_AT_MIN_ISO}T00:00:00.000Z`));
    expect(joinedAtMaxTime(NOW) - joinedAtMinTime()).toBeGreaterThan(0);
    expect(joinedAtMaxTime(NOW)).toBe(startOfUtcDay(NOW) + JOINED_AT_MAX_DAYS_AHEAD * 86_400_000);
  });
});

// ────────────────────────────────────────────────────────────────────────────
// 2. POST /api/employees — the window as the client sees it
// ────────────────────────────────────────────────────────────────────────────
describe('POST /api/employees — joinedAt window', () => {
  it.each([
    ['today', 0],
    ['+7 days', 7],
    ['+90 days', 90],
    ['exactly +180 days', 180],
  ])('accepts %s with 201', async (label, offset) => {
    const token = await loginToken(email('admin'));

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: empCode(`OK${offset}`), name: `JoinedAt ${label}`, joinedAt: utcDay(offset) });

    expect(res.status).toBe(201);
    expect(res.body.success).toBe(true);
    expect(res.body.data.id).toBeGreaterThan(0);
  }, 30_000);

  it('rejects +181 days with 400 naming the 180-day ceiling', async () => {
    const token = await loginToken(email('admin'));

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: empCode('OVER180'), name: 'JoinedAt Too Far', joinedAt: utcDay(181) });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error)).toMatch(/180 days in the future/i);
  }, 30_000);

  it('rejects 1999-12-31 with 400 naming the floor', async () => {
    const token = await loginToken(email('admin'));

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: empCode('TOOOLD'), name: 'JoinedAt Too Old', joinedAt: '1999-12-31' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error)).toMatch(/before 2000-01-01/i);
  }, 30_000);

  it('still rejects an absurd 2099-01-01 with 400', async () => {
    const token = await loginToken(email('admin'));

    const res = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: empCode('Y2099'), name: 'JoinedAt 2099', joinedAt: '2099-01-01' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error)).toMatch(/future/i);
  }, 30_000);
});

// ────────────────────────────────────────────────────────────────────────────
// 3. The update path — the window is not only enforced on create
// ────────────────────────────────────────────────────────────────────────────
describe('PUT /api/employees/:id — joinedAt window on update', () => {
  it('accepts a +30 day hire date on an existing employee', async () => {
    const token = await loginToken(email('admin'));

    const created = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: empCode('UPD'), name: 'JoinedAt Update Target', joinedAt: utcDay(0) });
    expect(created.status).toBe(201);

    const planned = utcDay(30);
    const res = await request(app)
      .put(`/api/employees/${created.body.data.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ joinedAt: planned });

    expect(res.status).toBe(200);
    // The column is DATE, so the response carries the same UTC calendar day.
    expect(String(res.body.data.joinedAt).slice(0, 10)).toBe(planned);
  }, 30_000);

  it('rejects a +181 day hire date on update with 400', async () => {
    const token = await loginToken(email('admin'));

    const created = await request(app)
      .post('/api/employees')
      .set('Authorization', `Bearer ${token}`)
      .send({ code: empCode('UPDBAD'), name: 'JoinedAt Update Reject', joinedAt: utcDay(0) });
    expect(created.status).toBe(201);

    const res = await request(app)
      .put(`/api/employees/${created.body.data.id}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ joinedAt: utcDay(181) });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error)).toMatch(/180 days in the future/i);
  }, 30_000);
});
