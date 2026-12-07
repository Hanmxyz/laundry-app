/**
 * Zod schemas for the shift-template WRITE side.
 *
 * THE `branchId` RULE — identical to customers/employees: a template belongs to
 * a branch resolved from the SESSION, so a payload `branchId` is refused
 * outright (`z.never().optional()`) instead of silently ignored.
 *
 * Times are `HH:MM` strings on the wire. End earlier than start is ALLOWED —
 * that is a midnight-crossing window ("22:00" -> "06:00"), not a validation
 * error. Equal start and end is refused: an empty window would never resolve.
 */
import { z } from 'zod';

const hhmm = z
  .string()
  .trim()
  .regex(/^([01]\d|2[0-3]):[0-5]\d$/, 'must be a time in HH:MM (24h) form');

const templateName = z.string().trim().min(1, 'Shift name is required').max(100);

/** Any real `branchId` value is refused; `undefined` (absent) is fine. */
const forbiddenBranchId = z
  .never({
    message:
      'branchId cannot be set from the payload. The branch is resolved from the session: ' +
      'a branch account writes into its own branch, and a central-office account selects one with X-Branch-Id.',
  })
  .optional();

const windowTimes = {
  startTime: hhmm,
  endTime: hhmm,
};

/**
 * Lateness tolerance for the CLOSE of this window, in minutes after `endTime`.
 *
 * Upper bound is 12 hours: the grace only decides `late`, so a huge value would
 * make the flag meaningless rather than dangerous — but it would also mean a
 * shift can be closed "on time" a day later, which is not a tolerance, it is a
 * disabled flag. Omitted on create = the schema default (60).
 */
const closeGrace = z
  .number({ message: 'closeGraceMinutes must be an integer between 0 and 720' })
  .int('closeGraceMinutes must be an integer between 0 and 720')
  .min(0, 'closeGraceMinutes cannot be negative')
  .max(720, 'closeGraceMinutes cannot exceed 720 (12 hours)');

function rejectEmptyWindow(
  value: { startTime?: string; endTime?: string },
  ctx: z.RefinementCtx
): void {
  if (value.startTime !== undefined && value.endTime !== undefined && value.startTime === value.endTime) {
    ctx.addIssue({
      code: 'custom',
      message: 'startTime and endTime cannot be equal — a shift window must cover at least one minute.',
    });
  }
}

export const createShiftTemplateSchema = z
  .object({
    name: templateName,
    ...windowTimes,
    closeGraceMinutes: closeGrace.optional(),
    branchId: forbiddenBranchId,
  })
  .strict()
  .superRefine(rejectEmptyWindow);

/** Update payload: every field optional, at least one key required. */
export const updateShiftTemplateSchema = z
  .object({
    name: templateName.optional(),
    startTime: hhmm.optional(),
    endTime: hhmm.optional(),
    closeGraceMinutes: closeGrace.optional(),
    branchId: forbiddenBranchId,
  })
  .strict()
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  })
  .superRefine(rejectEmptyWindow);

/** The ONLY activation path — there is no DELETE route in this family. */
export const shiftTemplateStatusSchema = z
  .object({
    isActive: z.boolean({ message: 'isActive must be a boolean' }),
  })
  .strict();

export type CreateShiftTemplatePayload = z.infer<typeof createShiftTemplateSchema>;
export type UpdateShiftTemplatePayload = z.infer<typeof updateShiftTemplateSchema>;
export type ShiftTemplateStatusPayload = z.infer<typeof shiftTemplateStatusSchema>;
