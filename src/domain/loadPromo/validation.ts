/**
 * Zod schemas for the LOAD promo module (Wave 13).
 *
 * There is only one writable shape: the superadmin-only settings update. Every
 * field is OPTIONAL — the owner may flip `isActive` without restating the
 * threshold — but an EMPTY body is refused, because "update nothing" is always a
 * client bug and a silent 200 would hide it.
 *
 * `isActive` is a STRICT boolean: the string "true" is a 400. A payload that
 * accepts both spellings ends up with a promo that is enabled on one client and
 * disabled on another, and nobody can tell which one lied.
 *
 * `rewardAmount` reuses the ORDER module's `money` schema (the same rule that
 * guards every other rupiah field in this API) instead of growing a second
 * regex that could drift from it.
 */
import { z } from 'zod';
import { money } from '../orders/validation';

export const updateLoadPromoSettingsSchema = z
  .object({
    isActive: z.boolean({ message: 'isActive must be a boolean (true or false), not a string' }).optional(),
    paidLoadsBefore: z
      .number({ message: 'paidLoadsBefore must be an integer >= 0' })
      .int('paidLoadsBefore must be a whole number of loads')
      .min(0, 'paidLoadsBefore must be at least 0')
      .max(1000, 'paidLoadsBefore must be at most 1000 — a card that never pays out is not a promo')
      .optional(),
    rewardAmount: money.optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.isActive !== undefined ||
      value.paidLoadsBefore !== undefined ||
      value.rewardAmount !== undefined,
    {
      message: 'at least one of isActive, paidLoadsBefore, rewardAmount is required',
    }
  );

export type UpdateLoadPromoSettingsPayload = z.infer<typeof updateLoadPromoSettingsSchema>;
