/**
 * Zod schemas for the service catalogue WRITE side.
 *
 * Rules enforced here:
 *   * `price` must be >= 0 — 0 is a legitimate price (a complimentary or
 *     bundled line), only a NEGATIVE price is a bug;
 *   * `unitType` and `category` must be members of the Prisma enums, so an
 *     unknown value is a 400 instead of a database error;
 *   * `tracksStock` is DERIVED from `category` (ITEM = tracked): a client that
 *     still sends the key gets a 400, because two sources of truth for one
 *     fact is how an ITEM row silently ends up untracked;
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

/**
 * Coerced so a client may send 7000 or "7000". Zero is accepted: a free line
 * (complimentary service, bundled item) is a real catalogue entry. Only a
 * NEGATIVE price is refused, plus a non-finite one.
 */
const servicePrice = z.coerce
  .number()
  .min(0, 'Service price cannot be negative')
  .max(999_999_999_999.99, 'Service price is out of range');

const serviceUnitType = z.enum(['KG', 'ITEM', 'COIN', 'SASET', 'LOAD', 'JERIGEN']);
const serviceCategory = z.enum(['SELF_SERVICE', 'FULL_SERVICE', 'EXPRESS', 'ITEM']);

const nonNegativeInt = (label: string) =>
  z.coerce.number().int(`${label} must be a whole number`).min(0, `${label} cannot be negative`);

const TRACKS_STOCK_REMOVAL_MESSAGE =
  'tracksStock is no longer accepted: it is DERIVED from category ' +
  '(category ITEM is always stock-tracked, every other category is not). Remove the key.';

/**
 * Reject a client that still sends `tracksStock`. The flag is now derived
 * from `category` on every write, so accepting it (even stripped silently)
 * would let a client believe it controls a fact it no longer does.
 *
 * Runs as a `z.preprocess` on the RAW payload because zod's default object
 * parse STRIPS unknown keys — a superRefine would never see the key.
 */
function rejectClientSuppliedTracksStock<Schema extends z.ZodType>(schema: Schema) {
  return z.preprocess((raw, ctx) => {
    if (typeof raw === 'object' && raw !== null && 'tracksStock' in raw) {
      ctx.addIssue({
        code: 'custom',
        path: ['tracksStock'],
        message: TRACKS_STOCK_REMOVAL_MESSAGE,
      });
    }
    return raw;
  }, schema);
}

/**
 * Reject `initialStock` on the UPDATE payload (create-only concept) at the
 * same raw-payload level, so a PUT carrying the key is a 400 naming it —
 * never a silent strip that answers 200 while the client believes it seeded.
 */
function rejectInitialStockOnUpdate<Schema extends z.ZodType>(schema: Schema) {
  return z.preprocess((raw, ctx) => {
    if (typeof raw === 'object' && raw !== null && 'initialStock' in raw) {
      ctx.addIssue({
        code: 'custom',
        path: ['initialStock'],
        message:
          'initialStock is not accepted on update — opening stock is set at service creation. ' +
          'Later stock arrives via POST /api/branch-stocks/restock.',
      });
    }
    return raw;
  }, schema);
}

/**
 * Wave 5 rule, one source of truth: only a category-ITEM service
 * (soap/softener) tracks stock, and it tracks stock BY CONSTRUCTION — the
 * column is derived from the category, never accepted. `minStock` is only
 * meaningful while tracking, i.e. only for category ITEM.
 */
function assertCategoryStockRules(
  value: { category?: string; minStock?: number | null },
  ctx: z.RefinementCtx
): void {
  if (typeof value.minStock === 'number' && value.minStock > 0 && value.category !== 'ITEM') {
    ctx.addIssue({
      code: 'custom',
      path: ['minStock'],
      message: 'minStock is only allowed for category ITEM (stock-tracked shelf goods).',
    });
  }
}

/** One opening-stock seed line: which branch, how many units on the shelf. */
export const initialStockLineSchema = z.object({
  branchId: z.coerce
    .number()
    .int('branchId must be a whole number')
    .positive('branchId must be a positive integer'),
  quantity: z.coerce
    .number()
    .int('quantity must be a whole number')
    .positive('quantity must be a positive integer'),
});

export type InitialStockLine = z.infer<typeof initialStockLineSchema>;

export const createServiceSchema = rejectClientSuppliedTracksStock(
  z
    .object({
      code: serviceCode,
      name: serviceName,
      unitType: serviceUnitType,
      category: serviceCategory,
      price: servicePrice,
      minStock: nonNegativeInt('minStock').optional(),
      coinOut: nonNegativeInt('coinOut').optional(),
      durationMin: nonNegativeInt('durationMin').optional(),
      sortOrder: nonNegativeInt('sortOrder').optional(),
      description: serviceDescription,
      /**
       * Opening stock per branch — allowed ONLY for category ITEM (the same
       * rule as minStock): a KG wash has no shelf to seed. Empty array is
       * treated exactly like an absent key. Duplicate branchIds are refused;
       * the usecase re-checks branch existence and the caller's scope.
       */
      initialStock: z.array(initialStockLineSchema).optional(),
    })
    .superRefine(assertCategoryStockRules)
    .superRefine((value, ctx) => {
      if ((value.initialStock?.length ?? 0) > 0 && value.category !== 'ITEM') {
        ctx.addIssue({
          code: 'custom',
          path: ['initialStock'],
          message:
            'initialStock is only allowed for category ITEM (soap/softener and other shelf goods).',
        });
      }
      if (value.initialStock) {
        const seen = new Set<number>();
        for (const line of value.initialStock) {
          if (seen.has(line.branchId)) {
            ctx.addIssue({
              code: 'custom',
              path: ['initialStock'],
              message: `Duplicate branchId ${line.branchId} in initialStock — each branch may be seeded once.`,
            });
            break;
          }
          seen.add(line.branchId);
        }
      }
    })
);

/**
 * Update payload: every field optional, at least one key required.
 *
 * `initialStock` is NOT accepted here — opening stock is a CREATE-only
 * concept; later stock arrives via POST /api/branch-stocks/restock. A PUT
 * carrying `initialStock` is a 400 (see rejectInitialStockOnUpdate), never a
 * silent strip.
 */
export const updateServiceSchema = rejectInitialStockOnUpdate(
  rejectClientSuppliedTracksStock(
    z
      .object({
        code: serviceCode.optional(),
        name: serviceName.optional(),
        unitType: serviceUnitType.optional(),
        category: serviceCategory.optional(),
        price: servicePrice.optional(),
        minStock: nonNegativeInt('minStock').optional(),
        coinOut: nonNegativeInt('coinOut').optional(),
        durationMin: nonNegativeInt('durationMin').optional(),
        sortOrder: nonNegativeInt('sortOrder').optional(),
        description: serviceDescription,
      })
      .refine((value) => Object.keys(value).length > 0, {
        message: 'At least one field must be supplied',
      })
      .superRefine((value, ctx) => {
        if (value.category !== undefined) {
          assertCategoryStockRules({ category: value.category, minStock: value.minStock }, ctx);
        }
      })
  )
);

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
