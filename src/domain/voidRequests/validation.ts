/**
 * Zod schemas for the void-request write side.
 *
 * `branchId` and `orderId` never come from a payload: the branch is resolved
 * from the session, and the order is the route parameter. A client that sends
 * either is refused rather than silently ignored.
 */
import { z } from 'zod';

export const createVoidRequestSchema = z
  .object({
    reason: z
      .string()
      .trim()
      .min(1, 'A void request must carry a reason')
      .max(255, 'The reason cannot exceed 255 characters'),
    branchId: z
      .never({ message: 'branchId cannot be set from the payload — it is resolved from the session.' })
      .optional(),
    orderId: z
      .never({ message: 'orderId cannot be set from the payload — it is the route parameter.' })
      .optional(),
  })
  .strict();

export const decideVoidRequestSchema = z
  .object({
    decision: z.enum(['APPROVED', 'REJECTED'], {
      message: 'decision must be APPROVED or REJECTED',
    }),
    branchId: z
      .never({ message: 'branchId cannot be set from the payload — it is resolved from the session.' })
      .optional(),
  })
  .strict();

export type CreateVoidRequestPayload = z.infer<typeof createVoidRequestSchema>;
export type DecideVoidRequestPayload = z.infer<typeof decideVoidRequestSchema>;
