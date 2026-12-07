/**
 * Zod schemas for the branch price override write side (Android: HargaOutlet).
 *
 * `branchId` never comes from a payload — the branch is resolved from the
 * session, exactly like every other branch-owned write. The payload names a
 * SERVICE and a price; nothing else.
 */
import { z } from 'zod';

export const upsertBranchPriceSchema = z
  .object({
    serviceId: z.coerce
      .number()
      .int('serviceId must be a whole number')
      .positive('serviceId must be a positive integer'),
    price: z.coerce
      .number()
      .positive('price must be greater than zero')
      .max(999_999_999_999.99, 'price is out of range'),
    branchId: z
      .never({ message: 'branchId cannot be set from the payload — it is resolved from the session.' })
      .optional(),
  })
  .strict();

export type UpsertBranchPricePayload = z.infer<typeof upsertBranchPriceSchema>;

/**
 * Availability toggle for one service in the caller's branch.
 *
 * `isActive` is REQUIRED and strictly boolean: a body that omits it must not
 * be read as "deactivate", and a body of `{ isActive: 'false' }` must not be
 * coerced into truthy nonsense. The service is named in the PATH, never in the
 * body, so there is exactly one way to address it.
 */
export const branchPriceStatusSchema = z
  .object({
    isActive: z.boolean({
      message: 'isActive is required and must be a boolean (true or false)',
    }),
  })
  .strict();

export type BranchPriceStatusPayload = z.infer<typeof branchPriceStatusSchema>;
