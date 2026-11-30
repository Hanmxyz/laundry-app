/**
 * Zod schemas for the expense write side.
 *
 * `branchId` never comes from a payload — the branch is resolved from the
 * session. Money is a decimal STRING (same rule as orders/payments), must be
 * greater than zero, and is re-checked by a CHECK constraint in the database.
 */
import { z } from 'zod';

const MONEY_RE = /^\d{1,12}(\.\d{1,2})?$/;

const amount = z
  .string()
  .trim()
  .regex(MONEY_RE, 'amount must be a decimal string with up to 2 decimal places')
  .refine((value) => Number(value) > 0, { message: 'amount must be greater than zero' });

const forbiddenBranchId = z
  .never({ message: 'branchId cannot be set from the payload — it is resolved from the session.' })
  .optional();

export const createExpenseSchema = z
  .object({
    category: z
      .string()
      .trim()
      .min(1, 'category is required')
      .max(50, 'category cannot exceed 50 characters'),
    amount,
    note: z.string().trim().max(255, 'note cannot exceed 255 characters').optional(),
    branchId: forbiddenBranchId,
  })
  .strict();

/** The ONLY mutation path — there is no PUT and no DELETE route. */
export const expenseStatusSchema = z
  .object({
    status: z.enum(['ACTIVE', 'INACTIVE'], { message: 'status must be ACTIVE or INACTIVE' }),
  })
  .strict();

export type CreateExpensePayload = z.infer<typeof createExpenseSchema>;
export type ExpenseStatusPayload = z.infer<typeof expenseStatusSchema>;
