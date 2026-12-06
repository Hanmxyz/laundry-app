import { Prisma } from '@prisma/client';

/**
 * The UNIQUE index a P2002 actually fired on, as a lowercase string.
 *
 * ── WHY THIS IS NOT `err.meta.target` ──────────────────────────────────────
 * With the classic Prisma engine, P2002 carried `meta.target: ['email']`.
 * Prisma 7 with `@prisma/adapter-mariadb` does NOT: `meta.target` is absent and
 * the index name arrives one level deeper, in the driver's own error:
 *
 *   meta.driverAdapterError.cause.constraint.index  ->  'users_email_key'
 *   meta.driverAdapterError.cause.originalMessage   ->  "Duplicate entry
 *       'x@y' for key 'users.users_email_key'"
 *
 * Measured 2026-12-06 against laundry_db: every branch that read `meta.target`
 * silently produced '' and fell through to the LAST arm of the switch, so a
 * duplicate email answered "An employee with that code already exists in this
 * branch". The status was right, the message pointed at the wrong field.
 * ───────────────────────────────────────────────────────────────────────────
 *
 * Three sources are tried, most precise first, so this keeps working if the
 * adapter shape changes again:
 *
 *   1. `meta.driverAdapterError.cause.constraint.index` (driver adapter, Prisma 7)
 *   2. `meta.target` (classic engine, still supported)
 *   3. `err.message` (last resort — it always names the index in the text)
 */
export function uniqueConstraintIndex(err: Prisma.PrismaClientKnownRequestError): string {
  const meta = err.meta as
    | {
        target?: unknown;
        driverAdapterError?: {
          cause?: { constraint?: { index?: unknown }; originalMessage?: unknown };
        };
      }
    | undefined;

  const driverIndex = meta?.driverAdapterError?.cause?.constraint?.index;
  if (typeof driverIndex === 'string' && driverIndex !== '') return driverIndex.toLowerCase();

  const target = meta?.target;
  if (Array.isArray(target) && target.length > 0) return target.join(',').toLowerCase();
  if (typeof target === 'string' && target !== '') return target.toLowerCase();

  const originalMessage = meta?.driverAdapterError?.cause?.originalMessage;
  if (typeof originalMessage === 'string' && originalMessage !== '') {
    return originalMessage.toLowerCase();
  }

  return err.message.toLowerCase();
}
