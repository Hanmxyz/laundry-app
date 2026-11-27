/**
 * Payload validation for shifts and opname lines.
 *
 * Note what is ABSENT: `openingQty`, `soldQty` and `difference` can never be sent.
 * They are derived by the server, so the carry-forward chain (`Stok -> Sisa ->
 * next Stok`) is a fact rather than a claim.
 */
import { z } from 'zod';

const forbiddenBranchId = z
  .never({
    message:
      'branchId cannot be set from the payload. The branch is resolved from the session: ' +
      'a branch account opens a shift in its own branch, and a central-office account selects one with X-Branch-Id.',
  })
  .optional();

/** Money on the wire is a NUMBER here, converted to DECIMAL by the repository. */
const money = z
  .number({ message: 'must be a number' })
  .min(0, 'cannot be negative')
  .max(10_000_000_000, 'looks like a typo');

const quantity = z
  .number({ message: 'closingQty must be a whole number' })
  .int('closingQty must be a whole number')
  .min(0, 'closingQty cannot be negative — count what is on the shelf')
  .max(1_000_000, 'closingQty looks like a typo');

export const openShiftSchema = z
  .object({
    openingCash: money.optional(),
    openingNote: z.string().trim().max(255).optional(),
    branchId: forbiddenBranchId,
  })
  .strict();

export const opnameLineSchema = z
  .object({
    closingQty: quantity,
  })
  .strict();

export const closeShiftSchema = z
  .object({
    closingCash: money,
    closingNote: z.string().trim().max(255).optional(),
  })
  .strict();

export type OpenShiftPayload = z.infer<typeof openShiftSchema>;
export type OpnameLinePayload = z.infer<typeof opnameLineSchema>;
export type CloseShiftPayload = z.infer<typeof closeShiftSchema>;
