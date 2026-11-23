/**
 * Zod schemas for the user WRITE side (Phase 2A).
 *
 * `branchId` is nullable on purpose: `null` means "central-office account".
 * Whether the CALLER is allowed to create such an account is a usecase rule
 * (only a scope_type = ALL caller may), not a schema rule — the schema must let
 * the value through so the usecase can answer with a 403 instead of a 400.
 */
import { z } from 'zod';

const userName = z.string().trim().min(1, 'Name is required').max(120);
const userEmail = z.string().trim().email('A valid email address is required').max(190);
const userPhone = z.string().trim().max(32).optional();
const userPassword = z.string().min(8, 'Password must be at least 8 characters').max(72);

export const createUserSchema = z.object({
  name: userName,
  email: userEmail,
  password: userPassword.optional(),
  phone: userPhone,
  roleId: z.number().int().positive('roleId must be a positive integer'),
  branchId: z.number().int().positive('branchId must be a positive integer').nullable().optional(),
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
