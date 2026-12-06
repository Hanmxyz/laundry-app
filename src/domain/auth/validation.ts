import { z } from 'zod';

/**
 * Login accepts EITHER identity, in the same request shape the client already
 * ships: `{email, password}` keeps working for central-office accounts, while a
 * cashier provisioned at the counter sends `{username, password}`.
 *
 * One field would be tempting, but the two are validated differently (a
 * username may not contain '@', an email must), and the client already has a
 * labelled input for each. Requiring at least one keeps the 400 explicit
 * instead of falling through to a 401 that hides a malformed request.
 */
export const loginSchema = z
  .object({
    username: z.string().trim().min(1).max(64).optional(),
    email: z.string().trim().email('A valid email address is required').max(190).optional(),
    password: z.string().min(1, 'Password is required'),
  })
  .refine((value) => Boolean(value.username || value.email), {
    message: 'username or email is required',
    path: ['username'],
  });

export const refreshSchema = z.object({
  refreshToken: z.string().min(1, 'Refresh token is required'),
});

/**
 * Self-service password change — the CASHIER's own door.
 *
 * The current password is required because possession of a session alone must
 * not be enough to rotate the credential: a stolen phone would otherwise let the
 * thief lock the real owner out. The 8-character floor matches every other
 * password-creating path in this API; the 72-character ceiling is bcrypt's
 * input limit, above which the extra bytes are silently ignored.
 */
export const changePasswordSchema = z.object({
  currentPassword: z.string().min(1, 'Current password is required').max(72),
  newPassword: z.string().min(8, 'Password must be at least 8 characters').max(72),
});

export type LoginInput = z.infer<typeof loginSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
export type ChangePasswordInput = z.infer<typeof changePasswordSchema>;
