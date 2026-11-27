/**
 * Payload validation for the manual stock count.
 *
 * `quantity` is ABSOLUTE, not a delta: the operator writes down what is on the
 * shelf ("Sabun: 149"), which is exactly what the paper shift sheet's `Stok`
 * column records. Turning that into a delta — and therefore into a ledger row —
 * is the repository's job, inside one transaction.
 */
import { z } from 'zod';

/**
 * Any real `branchId` value is refused; `undefined` (absent) is fine.
 *
 * Same rule as every other branch-owned module: the target branch comes from the
 * SESSION. The object is also `.strict()`, so a typo'd or smuggled key is a 400
 * rather than being silently dropped — the operator must never believe a row was
 * filed somewhere it never went.
 */
const forbiddenBranchId = z
  .never({
    message:
      'branchId cannot be set from the payload. The branch is resolved from the session: ' +
      'a branch account counts into its own branch, and a central-office account selects one with X-Branch-Id.',
  })
  .optional();

/**
 * An upper bound exists so a mistyped count ("149999999") is refused instead of
 * becoming a stock level nobody can sell down. 1,000,000 is arbitrary but far
 * beyond any real shelf.
 */
const stockQuantity = z
  .number({ message: 'quantity must be a whole number' })
  .int('quantity must be a whole number')
  .min(0, 'quantity cannot be negative — count what is on the shelf')
  .max(1_000_000, 'quantity looks like a typo');

export const setBranchStockSchema = z
  .object({
    quantity: stockQuantity,
    note: z.string().trim().max(255, 'note is at most 255 characters').optional(),
    branchId: forbiddenBranchId,
  })
  .strict();

export type SetBranchStockPayload = z.infer<typeof setBranchStockSchema>;
