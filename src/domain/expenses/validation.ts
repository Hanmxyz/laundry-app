/**
 * Zod schemas for the expense write side.
 *
 * `branchId` never comes from a payload — the branch is resolved from the
 * session. Money is a decimal STRING (same rule as orders/payments), must be
 * greater than zero, and is re-checked by a CHECK constraint in the database.
 *
 * TWO KINDS, ONE ENDPOINT
 *
 * `kind` is optional and defaults to OPERATIONAL, so every pre-existing client
 * payload `{ category, amount, note? }` keeps validating exactly as before.
 * The kind-specific rules (amount required for OPERATIONAL, items required for
 * RESTOCK, and each side rejecting the other's field) live in ONE `superRefine`
 * rather than a `discriminatedUnion`, because the messages the operator sees
 * ("amount is computed from the restock lines and cannot be sent") have to name
 * the offending field precisely — a union branch would surface a bare
 * "Unrecognized key" instead.
 */
import { z } from 'zod';

const MONEY_RE = /^\d{1,12}(\.\d{1,2})?$/;

const amount = z
  .string()
  .trim()
  .regex(MONEY_RE, 'amount must be a decimal string with up to 2 decimal places')
  .refine((value) => Number(value) > 0, { message: 'amount must be greater than zero' });

/** A unit cost may be 0.00 (a free sample) but never negative. */
const unitCost = z
  .string()
  .trim()
  .regex(MONEY_RE, 'unitCost must be a decimal string with up to 2 decimal places');

/**
 * The line-total mode: what the supplier receipt says for the whole line.
 * 0 is refused here (rather than in the amount builder) so the 400 names the
 * field the client actually sent — a zero line total is never a real purchase.
 */
const totalCost = z
  .string()
  .trim()
  .regex(MONEY_RE, 'totalCost must be a decimal string with up to 2 decimal places')
  .refine((value) => Number(value) > 0, { message: 'totalCost must be greater than zero' });

const forbiddenBranchId = z
  .never({ message: 'branchId cannot be set from the payload — it is resolved from the session.' })
  .optional();

const restockItem = z
  .object({
    serviceId: z
      .number({ message: 'serviceId must be a number' })
      .int('serviceId must be an integer')
      .positive('serviceId must be greater than zero'),
    quantity: z
      .number({ message: 'quantity must be a number' })
      .int('quantity must be an integer')
      .positive('quantity must be greater than zero'),
    // TWO PRICE MODES, EXACTLY ONE PER LINE — the Android form renders a
    // dropdown with "per unit" and "line total" options and sends whichever
    // the cashier picked. Which one is absent is the mode.
    unitCost: unitCost.optional(),
    totalCost: totalCost.optional(),
  })
  .strict()
  .superRefine((item, ctx) => {
    const given = [item.unitCost !== undefined, item.totalCost !== undefined].filter(Boolean).length;
    if (given === 2) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalCost'],
        message: `send either unitCost or totalCost for serviceId ${item.serviceId}, not both`,
      });
    }
    if (given === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['totalCost'],
        message: `send either unitCost or totalCost for serviceId ${item.serviceId}`,
      });
    }
  });

export const createExpenseSchema = z
  .object({
    kind: z.enum(['OPERATIONAL', 'RESTOCK'], { message: 'kind must be OPERATIONAL or RESTOCK' }).optional(),
    category: z
      .string()
      .trim()
      .min(1, 'category is required')
      .max(50, 'category cannot exceed 50 characters'),
    // Required for OPERATIONAL, forbidden for RESTOCK — enforced below, because
    // the same field has opposite rules in the two modes.
    amount: amount.optional(),
    note: z.string().trim().max(255, 'note cannot exceed 255 characters').optional(),
    items: z.array(restockItem).optional(),
    branchId: forbiddenBranchId,
  })
  .strict()
  .superRefine((value, ctx) => {
    const kind = value.kind ?? 'OPERATIONAL';

    if (kind === 'OPERATIONAL') {
      if (value.items !== undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['items'],
          message: 'items are only allowed when kind is RESTOCK',
        });
      }
      if (value.amount === undefined) {
        ctx.addIssue({ code: 'custom', path: ['amount'], message: 'amount is required' });
      }
      return;
    }

    // RESTOCK: the total is derived from the lines, so a client-supplied
    // amount is a contract violation rather than a value to be overridden.
    if (value.amount !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['amount'],
        message: 'amount is computed from the restock lines and cannot be sent',
      });
    }

    if (!value.items || value.items.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['items'],
        message: 'a restock expense needs at least one item',
      });
      return;
    }

    const seen = new Set<number>();
    for (const item of value.items) {
      if (seen.has(item.serviceId)) {
        ctx.addIssue({
          code: 'custom',
          path: ['items'],
          message: `duplicate serviceId ${item.serviceId} in items`,
        });
        return;
      }
      seen.add(item.serviceId);
    }
  });

/** The ONLY mutation path — there is no PUT and no DELETE route. */
export const expenseStatusSchema = z
  .object({
    status: z.enum(['ACTIVE', 'INACTIVE'], { message: 'status must be ACTIVE or INACTIVE' }),
  })
  .strict();

export type CreateExpensePayload = z.infer<typeof createExpenseSchema>;
export type ExpenseStatusPayload = z.infer<typeof expenseStatusSchema>;
