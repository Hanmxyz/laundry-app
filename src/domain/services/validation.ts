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

const serviceUnitType = z.enum(['KG', 'ITEM', 'COIN']);
const serviceCategory = z.enum(['SELF_SERVICE', 'FULL_SERVICE', 'EXPRESS']);

export const createServiceSchema = z.object({
  code: serviceCode,
  name: serviceName,
  unitType: serviceUnitType,
  category: serviceCategory,
  price: servicePrice,
  description: serviceDescription,
});

/** Update payload: every field optional, at least one key required. */
export const updateServiceSchema = z
  .object({
    code: serviceCode.optional(),
    name: serviceName.optional(),
    unitType: serviceUnitType.optional(),
    category: serviceCategory.optional(),
    price: servicePrice.optional(),
    description: serviceDescription,
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  });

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
