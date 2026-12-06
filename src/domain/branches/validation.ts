/**
 * Zod schemas for the branch WRITE side (Phase 2A).
 *
 * `isCentral` is accepted on create only so a payload carrying it does not fail
 * validation; the usecase strips it. The central-office row is a singleton owned
 * by `src/seed.ts` — see the comment in usecase.ts.
 */
import { z } from 'zod';

const branchCode = z
  .string()
  .trim()
  .min(2, 'Branch code must be at least 2 characters')
  .max(32, 'Branch code must be at most 32 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]*$/,
    'Branch code may only contain letters, digits and dashes, and must start with a letter or digit'
  );

const branchName = z.string().trim().min(1, 'Branch name is required').max(120);
const branchAddress = z.string().trim().max(1000).optional();
const branchPhone = z.string().trim().max(32).optional();

export const createBranchSchema = z.object({
  code: branchCode,
  name: branchName,
  address: branchAddress,
  phone: branchPhone,
  isCentral: z.boolean().optional().default(false),
});

/**
 * Update payload: every field optional, at least one required.
 *
 * `isCentral` is deliberately ABSENT. Zod strips unknown keys, so a client that
 * sends it is silently ignored rather than rejected — and the usecase strips it
 * again defensively. Promoting a branch to the central office is a data-integrity
 * decision, not a form field.
 */
export const updateBranchSchema = z
  .object({
    code: branchCode.optional(),
    name: branchName.optional(),
    address: branchAddress,
    phone: branchPhone,
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  });

export const branchStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

/** The admin account created together with a branch (POST /api/branches). */
export const branchAdminSchema = z.object({
  name: z.string().trim().min(1, 'Admin name is required').max(120),
  email: z.string().trim().email('A valid email address is required'),
  /** Omitted -> derived from the email local part. */
  username: z.string().trim().optional(),
  phone: z.string().trim().max(32).optional(),
  password: z.string().min(8, 'Password must be at least 8 characters').max(72).optional(),
});

export const createBranchWithAdminSchema = z.object({
  code: branchCode,
  name: branchName,
  address: branchAddress,
  phone: branchPhone,
  admin: branchAdminSchema,
});

export type CreateBranchPayload = z.infer<typeof createBranchSchema>;
export type UpdateBranchPayload = z.infer<typeof updateBranchSchema>;
export type BranchStatusPayload = z.infer<typeof branchStatusSchema>;
export type CreateBranchWithAdminPayload = z.infer<typeof createBranchWithAdminSchema>;
