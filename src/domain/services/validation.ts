/**
 * Zod schemas for the service catalogue WRITE side.
 *
 * Rules enforced here:
 *   * `price` must be > 0 — a free service is a bug, not a price list entry;
 *   * `unitType` and `category` must be members of the Prisma enums, so an
 *     unknown value is a 400 instead of a database error;
 *   * there is no DELETE route — retirement is `PATCH /:id/status`.
 */
import { z } from 'zod';

const serviceCode = z
  .string()
  .trim()
  .min(1, 'Service code is required')
  .max(32, 'Service code must be at most 32 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]*$/,
    'Service code may only contain letters, digits and dashes, and must start with a letter or digit'
  );

const serviceName = z.string().trim().min(1, 'Service name is required').max(120);
const serviceDescription = z.string().trim().max(1000).optional();

/** Coerced so a client may send 7000 or "7000"; the usecase rejects <= 0. */
const servicePrice = z.coerce
  .number()
  .positive('Service price must be greater than 0')
  .max(999_999_999_999.99, 'Service price is out of range');

const serviceUnitType = z.enum(['KG', 'ITEM', 'COIN', 'SASET', 'LOAD', 'JERIGEN']);
const serviceCategory = z.enum(['SELF_SERVICE', 'FULL_SERVICE', 'EXPRESS', 'ITEM']);

const nonNegativeInt = (label: string) =>
  z.coerce.number().int(`${label} must be a whole number`).min(0, `${label} cannot be negative`);

/**
 * Wave 5 rule: only a category-ITEM service (soap/softener) may track stock.
 * Stock tracking on a KG wash or a COIN sale would be a shelf count of
 * something that has no shelf.
 */
function assertTracksStockIsItemOnly(
  value: { tracksStock?: boolean; category?: string; minStock?: number | null },
  ctx: z.RefinementCtx
): void {
  if (value.tracksStock === true && value.category !== 'ITEM') {
    ctx.addIssue({
      code: 'custom',
      path: ['tracksStock'],
      message:
        'tracksStock is only allowed for category ITEM (soap/softener and other shelf goods). ' +
        'A KG/COIN service has no shelf to count.',
    });
  }
  const minStock = value.minStock;
  if (typeof minStock === 'number' && minStock > 0 && value.tracksStock !== true) {
    ctx.addIssue({
      code: 'custom',
      path: ['minStock'],
      message: 'minStock is only meaningful when tracksStock is true.',
    });
  }
}

export const createServiceSchema = z.object({
  code: serviceCode,
  name: serviceName,
  unitType: serviceUnitType,
  category: serviceCategory,
  price: servicePrice,
  tracksStock: z.boolean().optional(),
  minStock: nonNegativeInt('minStock').optional(),
  coinOut: nonNegativeInt('coinOut').optional(),
  durationMin: nonNegativeInt('durationMin').optional(),
  sortOrder: nonNegativeInt('sortOrder').optional(),
  description: serviceDescription,
}).superRefine(assertTracksStockIsItemOnly);

/** Update payload: every field optional, at least one key required. */
export const updateServiceSchema = z
  .object({
    code: serviceCode.optional(),
    name: serviceName.optional(),
    unitType: serviceUnitType.optional(),
    category: serviceCategory.optional(),
    price: servicePrice.optional(),
    tracksStock: z.boolean().optional(),
    minStock: nonNegativeInt('minStock').optional(),
    coinOut: nonNegativeInt('coinOut').optional(),
    durationMin: nonNegativeInt('durationMin').optional(),
    sortOrder: nonNegativeInt('sortOrder').optional(),
    description: serviceDescription,
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  })
  .superRefine(assertTracksStockIsItemOnly);

/**
 * The body of PATCH /:id/status. It mirrors the other catalogue families so the
 * client sends `{ status: 'INACTIVE' }` everywhere; the usecase maps it onto the
 * boolean `isActive` column.
 */
export const serviceStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

export type CreateServicePayload = z.infer<typeof createServiceSchema>;
export type UpdateServicePayload = z.infer<typeof updateServiceSchema>;
export type ServiceStatusPayload = z.infer<typeof serviceStatusSchema>;
