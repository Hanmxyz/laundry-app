/**
 * POST /api/auth/change-password — the CASHIER's OWN password door.
 *
 * This is the second of the two password doors and it is deliberately NOT the
 * administrative reset (`PUT /api/employees/:id/password`). The differences this
 * suite pins down:
 *
 *   * it needs only a valid SESSION — no `canUpdate` grant on any menu, so a
 *     plain KASIR can rotate its own credential,
 *   * it demands the CURRENT password, because a session alone must not be
 *     enough to lock the real owner out of a stolen phone,
 *   * the caller stays LOGGED IN: the write bumps `token_version`, so the token
 *     this request arrived on dies and the response carries the replacement.
 *
 * The fixture is a throwaway KASIR account created here and deleted in
 * `afterAll`. It is never a seeded demo account: a suite that mutates
 * `rina`/`dewi` would leave the dev database on a password nobody wrote down, and
 * the second run would fail for a reason that has nothing to do with the code.
 */
import request from 'supertest';
import bcrypt from 'bcrypt';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import app from '../app';
import { prisma } from '../config/database';

const RUN = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

/** The fixture's original credential, and the one it rotates to. */
const ORIGINAL_PASSWORD = 'Cashier!Pass1';
const NEW_PASSWORD = 'Cashier!Pass2';

const username = `cp${RUN}`.toLowerCase();

const state: {
  userId?: number;
  /** Token issued by the login that happened BEFORE the change. */
  oldToken?: string;
  /** Pair handed back by the successful change. */
  newToken?: string;
  newRefreshToken?: string;
} = {};

const auth = (token: string) => ({ Authorization: `Bearer ${token}` });

beforeAll(async () => {
  // Low rounds: a fixture hash, not a production credential.
  const passwordHash = await bcrypt.hash(ORIGINAL_PASSWORD, 4);

  const role = await prisma.role.create({
    data: { name: `ROLE-CP-KASIR-${RUN}`, isSuper: false, scopeType: 'BRANCH', isSystem: false },
  });

  const user = await prisma.user.create({
    data: {
      name: `ChangePassword Kasir ${RUN}`,
      username,
      // No email on purpose: a counter-provisioned cashier has none, and the
      // login must work with the username alone.
      password: passwordHash,
      status: 'ACTIVE',
      roleId: role.id,
      branchId: null,
    },
  });
  state.userId = user.id;

  const login = await request(app)
    .post('/api/auth/login')
    .send({ username, password: ORIGINAL_PASSWORD });
  expect(login.status).toBe(200);
  state.oldToken = login.body.data.token as string;
}, 60_000);

afterAll(async () => {
  if (state.userId) await prisma.user.deleteMany({ where: { id: state.userId } });
  await prisma.role.deleteMany({ where: { name: `ROLE-CP-KASIR-${RUN}` } });
  await prisma.$disconnect();
}, 60_000);

describe('POST /api/auth/change-password', () => {
  it('rejects a request with no session at all', async () => {
    const res = await request(app)
      .post('/api/auth/change-password')
      .send({ currentPassword: ORIGINAL_PASSWORD, newPassword: NEW_PASSWORD });

    expect(res.status).toBe(401);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
  });

  it('rejects a new password shorter than 8 characters', async () => {
    const res = await request(app)
      .post('/api/auth/change-password')
      .set(auth(state.oldToken as string))
      .send({ currentPassword: ORIGINAL_PASSWORD, newPassword: 'short' });

    expect(res.status).toBe(400);
    expect(res.body.success).toBe(false);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    // The schema's own message, so the client can show it verbatim.
    expect(JSON.stringify(res.body.error)).toContain('at least 8 characters');
  });

  it('rejects a wrong current password with 401', async () => {
    const res = await request(app)
      .post('/api/auth/change-password')
      .set(auth(state.oldToken as string))
      .send({ currentPassword: 'NotMyPassword1', newPassword: NEW_PASSWORD });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('UNAUTHORIZED');
    // Named on purpose: the caller already holds a session for this account, so
    // there is nothing left to enumerate.
    expect(res.body.error.message).toBe('Current password is incorrect');
  });

  it('rejects a new password identical to the current one with 400', async () => {
    const res = await request(app)
      .post('/api/auth/change-password')
      .set(auth(state.oldToken as string))
      .send({ currentPassword: ORIGINAL_PASSWORD, newPassword: ORIGINAL_PASSWORD });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.message).toBe(
      'New password must be different from the current password'
    );
  });

  it('changes the password and returns a fresh token pair', async () => {
    const res = await request(app)
      .post('/api/auth/change-password')
      .set(auth(state.oldToken as string))
      .send({ currentPassword: ORIGINAL_PASSWORD, newPassword: NEW_PASSWORD });

    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(res.body.message).toBe('Password changed successfully');

    // Both are real strings: the Android client cannot read the httpOnly cookie,
    // so the access token MUST travel in the body.
    expect(typeof res.body.data.token).toBe('string');
    expect(res.body.data.token.length).toBeGreaterThan(20);
    expect(typeof res.body.data.refreshToken).toBe('string');
    expect(res.body.data.refreshToken.length).toBeGreaterThan(20);
    // A fresh pair, not the one the request arrived on.
    expect(res.body.data.token).not.toBe(state.oldToken);

    state.newToken = res.body.data.token as string;
    state.newRefreshToken = res.body.data.refreshToken as string;

    // The hash really changed on disk: the old password no longer verifies and
    // the new one does.
    const row = await prisma.user.findUnique({ where: { id: state.userId as number } });
    expect(await bcrypt.compare(ORIGINAL_PASSWORD, row?.password as string)).toBe(false);
    expect(await bcrypt.compare(NEW_PASSWORD, row?.password as string)).toBe(true);
  });

  it('kills the old access token and keeps the new one working', async () => {
    // `token_version` moved in the same write, so the token minted before the
    // change no longer matches the row.
    const old = await request(app).get('/api/auth/me').set(auth(state.oldToken as string));
    expect(old.status).toBe(401);
    expect(old.body.error.code).toBe('UNAUTHORIZED');

    const fresh = await request(app).get('/api/auth/me').set(auth(state.newToken as string));
    expect(fresh.status).toBe(200);
    expect(fresh.body.data.user.username).toBe(username);
  });

  it('lets the account log in with the new password only', async () => {
    const good = await request(app)
      .post('/api/auth/login')
      .send({ username, password: NEW_PASSWORD });
    expect(good.status).toBe(200);
    expect(good.body.data.user.username).toBe(username);

    const old = await request(app)
      .post('/api/auth/login')
      .send({ username, password: ORIGINAL_PASSWORD });
    expect(old.status).toBe(401);
    expect(old.body.error.code).toBe('UNAUTHORIZED');
  });

  it('restores the original password, leaving the fixture as found', async () => {
    const res = await request(app)
      .post('/api/auth/change-password')
      .set(auth(state.newToken as string))
      .send({ currentPassword: NEW_PASSWORD, newPassword: ORIGINAL_PASSWORD });

    expect(res.status).toBe(200);

    const login = await request(app)
      .post('/api/auth/login')
      .send({ username, password: ORIGINAL_PASSWORD });
    expect(login.status).toBe(200);
  });
});
