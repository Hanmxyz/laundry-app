/**
 * Zod schemas for the shift-closure write side.
 *
 * The server RECOMPUTES the recap — the payload carries only WHAT is being
 * closed (date + template) plus the physical cash count (uangFisik).
 * Client-supplied takings are never accepted, and `branchId` never comes from
 * a payload.
 *
 * `physicalCash` is REQUIRED on a manual close: a close is a settlement, and
 * the drawer count is the thing being settled. Omitting it is a 400, not a
 * close without a variance.
 */
import { z } from 'zod';

const MONEY_RE = /^\d{1,12}(\.\d{1,2})?$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

export const createShiftClosureSchema = z
  .object({
    businessDate: z.string().trim().regex(DATE_RE, 'businessDate must be a YYYY-MM-DD string'),
    shiftTemplateId: z
      .number({ message: 'shiftTemplateId must be a positive integer' })
      .int('shiftTemplateId must be a positive integer')
      .positive('shiftTemplateId must be a positive integer'),
    physicalCash: z
      .string({ message: 'physicalCash is required — a close must carry the counted drawer' })
      .trim()
      .regex(MONEY_RE, 'physicalCash must be a decimal string with up to 2 decimal places')
      .refine((value) => Number(value) >= 0, { message: 'physicalCash cannot be negative' }),
    branchId: z
      .never({ message: 'branchId cannot be set from the payload — it is resolved from the session.' })
      .optional(),
  })
  .strict();

export type CreateShiftClosurePayload = z.infer<typeof createShiftClosureSchema>;

/**
 * AUTO close body: same shape MINUS physicalCash — a drawer count is a
 * deliberate manual act (POST /api/shift-closures), never a side effect of
 * the last staff member clocking out.
 */
export const autoShiftClosureSchema = createShiftClosureSchema.omit({ physicalCash: true });

export type AutoShiftClosurePayload = z.infer<typeof autoShiftClosureSchema>;

/**
 * SETTLE body (PATCH /api/shift-closures/:id/settle): the drawer count for a
 * row that is already closed.
 *
 * `physicalCash` is the ONLY accepted field — the row's identity is the URL
 * id, the date/shift are frozen on the row, and the recap is already stored,
 * so there is nothing else a client could legitimately send. `.strict()` makes
 * any extra key a 400 rather than a silently ignored one.
 */
export const settleShiftClosureSchema = z
  .object({
    physicalCash: z
      .string({ message: 'physicalCash is required — settling a shift must carry the counted drawer' })
      .trim()
      .regex(MONEY_RE, 'physicalCash must be a decimal string with up to 2 decimal places')
      .refine((value) => Number(value) >= 0, { message: 'physicalCash cannot be negative' }),
    branchId: z
      .never({ message: 'branchId cannot be set from the payload — it is resolved from the session.' })
      .optional(),
  })
  .strict();

export type SettleShiftClosurePayload = z.infer<typeof settleShiftClosureSchema>;
