/**
 * Zod schemas for the Unit WRITE side.
 *
 * Deletion is never physical: there is no DELETE route at all, only
 * `PATCH /api/units/:id/status`, so a retired unit keeps every
 * historical reference intact.
 */
import { z } from 'zod';

const unitCode = z
  .string()
  .trim()
  .min(1, 'Unit code is required')
  .max(32, 'Unit code must be at most 32 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]*$/,
    'Unit code may only contain letters, digits and dashes, and must start with a letter or digit'
  );

const unitName = z.string().trim().min(1, 'Unit name is required').max(120);

export const createUnitSchema = z.object({
  code: unitCode,
  name: unitName,
});

/** Update payload: every field optional, at least one key required. */
export const updateUnitSchema = z
  .object({
    code: unitCode.optional(),
    name: unitName.optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  });

export const unitStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

export type CreateUnitPayload = z.infer<typeof createUnitSchema>;
export type UpdateUnitPayload = z.infer<typeof updateUnitSchema>;
export type UnitStatusPayload = z.infer<typeof unitStatusSchema>;
