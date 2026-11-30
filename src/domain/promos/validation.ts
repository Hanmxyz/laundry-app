/**
 * Zod schemas for the promo write side (Android: Promo).
 *
 * Rules:
 *   * `value` > 0 always; a PERSENTASE value may never exceed 100;
 *   * `days` is an array of the seven English abbreviations (empty = every
 *     day — an omitted/empty array is a valid "always" state, not a mistake);
 *   * the time and date windows are optional; when both ends are present the
 *     window must be non-degenerate;
 *   * there is no DELETE route — retirement is `PATCH /:id/status`.
 */
import { z } from 'zod';
import { PROMO_DAYS, PromoTargetType, PromoType } from './entity';

const DAYS_ENUM = PROMO_DAYS as [string, ...string[]];

const daysSchema = z
  .array(z.enum(DAYS_ENUM, { message: `days may only contain ${PROMO_DAYS.join(', ')}` }))
  .max(7, 'days cannot contain more than 7 entries');

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const timeStart = z
  .string()
  .regex(TIME_RE, 'timeStart must be HH:MM (00:00 - 23:59)')
  .optional()
  .nullable();
const timeEnd = z
  .string()
  .regex(TIME_RE, 'timeEnd must be HH:MM (00:00 - 23:59)')
  .optional()
  .nullable();

const dateStart = z
  .string()
  .regex(DATE_RE, 'dateStart must be YYYY-MM-DD')
  .optional()
  .nullable();
const dateEnd = z
  .string()
  .regex(DATE_RE, 'dateEnd must be YYYY-MM-DD')
  .optional()
  .nullable();

const valueSchema = z.coerce
  .number()
  .positive('value must be greater than zero')
  .max(99_999_999_999.99, 'value is out of range');

function assertWindows(value: { timeStart?: string | null; timeEnd?: string | null }, ctx: z.RefinementCtx): void {
  if (value.timeStart && value.timeEnd && value.timeStart === value.timeEnd) {
    ctx.addIssue({
      code: 'custom',
      path: ['timeEnd'],
      message: 'timeEnd cannot equal timeStart — an empty time window matches nothing.',
    });
  }
}

function assertDates(value: { dateStart?: string | null; dateEnd?: string | null }, ctx: z.RefinementCtx): void {
  if (value.dateStart && value.dateEnd && value.dateStart > value.dateEnd) {
    ctx.addIssue({
      code: 'custom',
      path: ['dateEnd'],
      message: 'dateEnd cannot be before dateStart.',
    });
  }
}

// The update schema leaves type/value optional, so the cap must consider the
// MERGED pair: only enforce it when both sides of the pair are present.
function assertPercentCap(
  value: { type?: PromoType; value?: number },
  ctx: z.RefinementCtx
): void {
  if (value.type === 'PERSENTASE' && value.value !== undefined && value.value > 100) {
    ctx.addIssue({
      code: 'custom',
      path: ['value'],
      message: 'A PERSENTASE promo cannot exceed 100 percent.',
    });
  }
}

export const createPromoSchema = z
  .object({
    name: z.string().trim().min(1, 'name is required').max(100, 'name cannot exceed 100 characters'),
    type: z.enum(['PERSENTASE', 'JUMLAH'] satisfies [PromoType, ...PromoType[]]),
    value: valueSchema,
    targetType: z.enum(['LAYANAN', 'KATEGORI'] satisfies [PromoTargetType, ...PromoTargetType[]]),
    targetRef: z.string().trim().min(1, 'targetRef is required').max(100, 'targetRef cannot exceed 100 characters'),
    days: daysSchema.optional(),
    timeStart,
    timeEnd,
    dateStart,
    dateEnd,
    isActive: z.boolean().optional(),
  })
  .superRefine(assertWindows)
  .superRefine(assertDates)
  .superRefine(assertPercentCap);

export const updatePromoSchema = z
  .object({
    name: z.string().trim().min(1, 'name is required').max(100, 'name cannot exceed 100 characters').optional(),
    type: z.enum(['PERSENTASE', 'JUMLAH'] satisfies [PromoType, ...PromoType[]]).optional(),
    value: valueSchema.optional(),
    targetType: z.enum(['LAYANAN', 'KATEGORI'] satisfies [PromoTargetType, ...PromoTargetType[]]).optional(),
    targetRef: z.string().trim().min(1, 'targetRef is required').max(100, 'targetRef cannot exceed 100 characters').optional(),
    days: daysSchema.optional(),
    timeStart,
    timeEnd,
    dateStart,
    dateEnd,
    isActive: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  })
  .superRefine(assertWindows)
  .superRefine(assertDates)
  .superRefine(assertPercentCap);

export const promoStatusSchema = z
  .object({ status: z.enum(['ACTIVE', 'INACTIVE'], { message: 'status must be ACTIVE or INACTIVE' }) })
  .strict();

export type CreatePromoPayload = z.infer<typeof createPromoSchema>;
export type UpdatePromoPayload = z.infer<typeof updatePromoSchema>;
export type PromoStatusPayload = z.infer<typeof promoStatusSchema>;
