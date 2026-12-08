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

/**
 * Payload for `POST /api/branch-stocks/restock` — stock ARRIVING at a branch,
 * with no money attached.
 *
 * This is deliberately not the same shape as `PUT /:serviceId`:
 *
 *   * `quantity` here is a POSITIVE DELTA ("20 sachets came in"), never an
 *     absolute count. The client must not have to know what was on the shelf
 *     before, because it cannot know it reliably — two devices restocking at
 *     once would each compute a stale absolute number and one would erase the
 *     other. The server adds.
 *   * zero is refused. A line that adds nothing is not a receipt; it would write
 *     a zero-delta ledger row claiming the shelf moved when it did not.
 *   * `unitCost` does not exist. This path records NO money — a branch that paid
 *     a supplier files `POST /api/expenses` with `kind: "RESTOCK"` instead, which
 *     is the only path that may move both the shelf and the books.
 */
const restockLine = z
  .object({
    serviceId: z
      .number({ message: 'serviceId must be a number' })
      .int('serviceId must be an integer')
      .positive('serviceId must be greater than zero'),
    quantity: z
      .number({ message: 'quantity must be a whole number' })
      .int('quantity must be a whole number')
      .positive('quantity must be greater than zero — a restock adds stock')
      .max(1_000_000, 'quantity looks like a typo'),
  })
  .strict();

/**
 * `MAX_RESTOCK_LINES` exists so one request cannot become an unbounded
 * transaction: every line is a counter upsert plus a ledger insert, all inside
 * the same commit. 50 is far above a real delivery note.
 */
export const MAX_RESTOCK_LINES = 50;

export const restockStockSchema = z
  .object({
    items: z
      .array(restockLine)
      .min(1, 'a restock needs at least one item')
      .max(MAX_RESTOCK_LINES, `a restock is at most ${MAX_RESTOCK_LINES} lines`),
    note: z.string().trim().max(255, 'note is at most 255 characters').optional(),
    branchId: forbiddenBranchId,
  })
  .strict();

export type RestockStockPayload = z.infer<typeof restockStockSchema>;
