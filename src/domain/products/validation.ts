/**
 * Zod schemas for the accessory catalogue WRITE side.
 *
 * THE `stock` RULE — read this before "fixing" the odd-looking `z.never()`:
 *
 *   `stock` is the CENTRAL stock counter. It may only move through the stock
 *   ledger, which arrives in Phase 4. Until then a new product starts at 0 and
 *   a stock adjustment is the ONLY way to change the counter, so a product form
 *   payload that carries `stock` is rejected outright rather than silently
 *   ignored — a silently ignored stock edit is how a warehouse ends up
 *   disagreeing with the database.
 *
 *   `z.never().optional()` is used INSTEAD OF a `.refine()` on purpose: the
 *   client sends `undefined` for an untouched optional field, and a refine
 *   (`value.stock === undefined`) would reject the key's mere presence in some
 *   JSON bodies. `never().optional()` accepts only the ABSENT/undefined case and
 *   fails with a clear message for any real value.
 *
 * `minStock` IS allowed — it is a reorder threshold, not a counter.
 */
import { z } from 'zod';

const productCode = z
  .string()
  .trim()
  .min(1, 'Product code is required')
  .max(32, 'Product code must be at most 32 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]*$/,
    'Product code may only contain letters, digits and dashes, and must start with a letter or digit'
  );

const productName = z.string().trim().min(1, 'Product name is required').max(120);
const productUnit = z.string().trim().min(1, 'Product unit is required').max(32);

const productPrice = z.coerce
  .number()
  .positive('Product price must be greater than 0')
  .max(999_999_999_999.99, 'Product price is out of range');

const productCost = z.coerce
  .number()
  .nonnegative('Product cost cannot be negative')
  .max(999_999_999_999.99, 'Product cost is out of range');

const productMinStock = z.coerce
  .number()
  .int('minStock must be a whole number')
  .min(0, 'minStock cannot be negative')
  .max(1_000_000, 'minStock is out of range');

/** See the file header: any real `stock` value is refused, `undefined` is fine. */
const forbiddenStock = z
  .never({ message: 'Stock cannot be set from the product form. Use a stock adjustment instead.' })
  .optional();

export const createProductSchema = z.object({
  code: productCode,
  name: productName,
  unit: productUnit,
  price: productPrice,
  cost: productCost.nullable().optional(),
  minStock: productMinStock.optional(),
  stock: forbiddenStock,
});

/** Update payload: every field optional, at least one key required. */
export const updateProductSchema = z
  .object({
    code: productCode.optional(),
    name: productName.optional(),
    unit: productUnit.optional(),
    price: productPrice.optional(),
    cost: productCost.nullable().optional(),
    minStock: productMinStock.optional(),
    stock: forbiddenStock,
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  });

export const productStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

export type CreateProductPayload = z.infer<typeof createProductSchema>;
export type UpdateProductPayload = z.infer<typeof updateProductSchema>;
export type ProductStatusPayload = z.infer<typeof productStatusSchema>;
