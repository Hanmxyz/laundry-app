/**
 * Zod schemas for the Category WRITE side.
 *
 * Deletion is never physical: there is no DELETE route at all, only
 * `PATCH /api/categories/:id/status`, so a retired category keeps every
 * historical reference intact.
 */
import { z } from 'zod';

const categoryCode = z
  .string()
  .trim()
  .min(1, 'Category code is required')
  .max(32, 'Category code must be at most 32 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]*$/,
    'Category code may only contain letters, digits and dashes, and must start with a letter or digit'
  );

const categoryName = z.string().trim().min(1, 'Category name is required').max(120);
const categoryDescription = z.string().trim().max(1000).optional();


export const createCategorySchema = z.object({
  code: categoryCode,
  name: categoryName,
  description: categoryDescription,
});

/** Update payload: every field optional, at least one key required. */
export const updateCategorySchema = z
  .object({
    code: categoryCode.optional(),
    name: categoryName.optional(),
    description: categoryDescription,
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  });

export const categoryStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

export type CreateCategoryPayload = z.infer<typeof createCategorySchema>;
export type UpdateCategoryPayload = z.infer<typeof updateCategorySchema>;
export type CategoryStatusPayload = z.infer<typeof categoryStatusSchema>;
