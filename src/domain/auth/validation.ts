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

export type LoginInput = z.infer<typeof loginSchema>;
export type RefreshInput = z.infer<typeof refreshSchema>;
