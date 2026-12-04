/**
 * Zod schemas for the shift-closure write side.
 *
 * The server RECOMPUTES the recap — the payload carries only WHAT is being
 * closed (date + template) plus the optional physical cash count (uangFisik).
 * Client-supplied takings are never accepted, and `branchId` never comes from
 * a payload.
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
      .string()
      .trim()
      .regex(MONEY_RE, 'physicalCash must be a decimal string with up to 2 decimal places')
      .refine((value) => Number(value) >= 0, { message: 'physicalCash cannot be negative' })
      .optional(),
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
