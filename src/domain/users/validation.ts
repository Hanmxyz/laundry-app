/**
 * Zod schemas for the user WRITE side (Phase 2A).
 *
 * `branchId` is nullable on purpose: `null` means "central-office account".
 * Whether the CALLER is allowed to create such an account is a usecase rule
 * (only a scope_type = ALL caller may), not a schema rule — the schema must let
 * the value through so the usecase can answer with a 403 instead of a 400.
 */
import { z } from 'zod';
import { USERNAME_MAX, USERNAME_MIN, USERNAME_RULE } from '../shared/username';

const userName = z.string().trim().min(1, 'Name is required').max(120);
/**
 * Optional from the username migration onward: a staff account is addressed by
 * `username`. When an address IS given it must still be a real one, because the
 * column is nullable, not unvalidated.
 */
const userEmail = z
  .string()
  .trim()
  .max(190)
  .email('A valid email address is required')
  .nullable()
  .optional();
const userUsername = z
  .string()
  .trim()
  .min(USERNAME_MIN, USERNAME_RULE)
  .max(USERNAME_MAX, USERNAME_RULE)
  .regex(/^[a-z0-9](?:[a-z0-9._-]{1,30}[a-z0-9])$/i, USERNAME_RULE);
const userPhone = z.string().trim().max(32).optional();
const userPassword = z.string().min(8, 'Password must be at least 8 characters').max(72);

export const createUserSchema = z.object({
  /**
   * OPTIONAL at the schema level, MANDATORY in practice unless `employeeId` is
   * given. A client that binds a new login to an existing employee already
   * named the person by sending that id — making it repeat the name would be a
   * second source of truth for the same field. The usecase enforces the rule
   * (`name is required when employeeId is not supplied`, a 400) because zod
   * cannot express "required unless another key is present" without turning
   * every other validation error into the same message.
   */
  name: userName.optional(),
  /** The login identity. Required unless `employeeId` supplies an account. */
  username: userUsername.optional(),
  email: userEmail,
  password: userPassword.optional(),
  phone: userPhone,
  roleId: z.number().int().positive('roleId must be a positive integer'),
  branchId: z.number().int().positive('branchId must be a positive integer').nullable().optional(),
  /**
   * Optional link to an existing employee. The employee must live in the
   * caller's effective branch (404 otherwise) and must not already have a login
   * (409). When `branchId` is omitted, the account inherits the employee's
   * branch — the branch always comes from a server-side source.
   *
   * The employee is also AUTHORITATIVE for `name` and `phone`: omit both to
   * inherit them, or send the employee's exact values. A different value is a
   * 400 rather than a silent override.
   */
  employeeId: z.number().int().positive('employeeId must be a positive integer').optional(),
});

export const resetPasswordSchema = z.object({
  password: userPassword.optional(),
});

export const userStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

export type CreateUserPayload = z.infer<typeof createUserSchema>;
export type ResetPasswordPayload = z.infer<typeof resetPasswordSchema>;
export type UserStatusPayload = z.infer<typeof userStatusSchema>;
