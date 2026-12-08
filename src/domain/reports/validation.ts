/**
 * Query validation for GET /api/reports/transaction-dashboard.
 *
 * A read has no body, so the usual `validateBody` middleware has nothing to
 * check — this schema is applied to `req.query` by the handler instead, and it
 * returns a CONCRETE period (`from`/`to` already resolved from the preset)
 * rather than an optional-keyed bag. Downstream code never has to ask "is this
 * a preset or a range?".
 *
 * WHY the preset is resolved here and not in the client: "Hari ini" must mean
 * today in ASIA/JAKARTA. A phone whose clock is set to another timezone, or a
 * server running in UTC, would otherwise disagree about which day the owner is
 * looking at — and the daily takings would be off by the evening's sales.
 */
import { z } from 'zod';
import { ValidationError } from '../../config/errors';
import { jakartaBusinessDate } from '../shared/jakarta';
import {
  addDays,
  countDaysInclusive,
  formatDateOnly,
  lastDayOfMonth,
  parseDateOnly,
  TransactionDashboardPeriod,
} from './transactionDashboard';

/** The presets the Android period filter offers. */
export const TRANSACTION_DASHBOARD_PRESETS = ['today', '7d', '30d', 'month'] as const;
export type TransactionDashboardPreset = (typeof TRANSACTION_DASHBOARD_PRESETS)[number];

/** A business date is a calendar label, so it must be a REAL day, not just shaped like one. */
const dateOnly = z
  .string()
  .refine((value) => parseDateOnly(value) !== null, {
    message: 'must be a real calendar date in YYYY-MM-DD format (e.g. 2026-12-05)',
  });

/**
 * A positive integer query parameter. Query values arrive as strings, so the
 * digit test is what rejects `bucketDays=7.5` and `bucketDays=abc` with ONE
 * readable message instead of zod's coercion noise.
 */
function intParam(name: string, min: number, max: number) {
  const message = `${name} must be an integer between ${min} and ${max}`;
  return z
    .string()
    .regex(/^\d+$/, message)
    .transform(Number)
    .refine((value) => value >= min && value <= max, { message });
}

/**
 * A boolean query parameter spelled the way a client actually sends it:
 * `true`/`1`/`false`/`0`, case-insensitive. Anything else is refused instead of
 * being coerced — `?includeVoided=yes` silently reading as false would hide the
 * cancelled notas the caller asked to see.
 */
function boolParam(name: string) {
  const message = `${name} must be true, 1, false or 0`;
  return z
    .string()
    .refine((value) => /^(true|1|false|0)$/i.test(value.trim()), { message })
    .transform((value) => /^(true|1)$/i.test(value.trim()))
    .optional();
}

const querySchema = z.object({
  from: dateOnly.optional(),
  to: dateOnly.optional(),
  preset: z.enum(TRANSACTION_DASHBOARD_PRESETS, {
    message: `preset must be one of ${TRANSACTION_DASHBOARD_PRESETS.join(', ')}`,
  }).optional(),
  bucketDays: intParam('bucketDays', 1, 31).optional(),
  limit: intParam('limit', 1, 500).optional(),
  includeVoided: boolParam('includeVoided'),
});

/**
 * Resolve a preset into an inclusive `[from, to]` range, in Jakarta terms.
 *
 * `today` is passed in (never read from the clock here) so the whole
 * computation stays pure and a test can pin it.
 */
export function resolvePresetRange(preset: TransactionDashboardPreset, today: string): { from: string; to: string } {
  const todayDate = parseDateOnly(today);
  if (!todayDate) throw new ValidationError('today must be a real calendar date in YYYY-MM-DD format');

  switch (preset) {
    case 'today':
      return { from: today, to: today };
    // "7 hari" / "Bulan ini" are INCLUSIVE of today: the 7-day window is today
    // plus the six days before it, which is what a shop owner counts as a week.
    case '7d':
      return { from: formatDateOnly(addDays(todayDate, -6)), to: today };
    case '30d':
      return { from: formatDateOnly(addDays(todayDate, -29)), to: today };
    case 'month': {
      const first = new Date(Date.UTC(todayDate.getUTCFullYear(), todayDate.getUTCMonth(), 1));
      return { from: formatDateOnly(first), to: formatDateOnly(lastDayOfMonth(todayDate)) };
    }
  }
}

/** The longest window one response may cover: a leap year plus a day of slack. */
const MAX_RANGE_DAYS = 366;

/**
 * Parse + validate the query and return the period to compute.
 *
 * `today` defaults to the Jakarta business date of the current instant. It is a
 * parameter only so a test can pin the clock; production never passes it.
 */
export function parseTransactionDashboardQuery(
  raw: unknown,
  today: string = jakartaBusinessDate()
): TransactionDashboardPeriod {
  const parsed = querySchema.safeParse(raw ?? {});
  if (!parsed.success) {
    // Same shape the `validate` middleware produces (`field: message`), so the
    // client sees one error format across every endpoint.
    const message = parsed.error.issues
      .map((issue) => `${issue.path.join('.') || 'query'}: ${issue.message}`)
      .join('; ');
    throw new ValidationError(message);
  }

  const { from, to, preset, bucketDays, limit, includeVoided } = parsed.data;

  // A preset IS a range, so sending both is two answers to one question. Refuse
  // instead of silently preferring one: a client that keeps sending `from` after
  // the user taps "7 hari" would otherwise be shown a window it did not ask for.
  if (preset !== undefined && (from !== undefined || to !== undefined)) {
    throw new ValidationError('from/to and preset are mutually exclusive: send a range or a preset, not both');
  }
  if ((from === undefined) !== (to === undefined)) {
    throw new ValidationError('from and to must be provided together');
  }

  let range: { from: string; to: string };
  if (from !== undefined && to !== undefined) {
    range = { from, to };
  } else {
    // No range and no preset: the screen's default is the current month.
    range = resolvePresetRange(preset ?? 'month', today);
  }

  // String comparison is exact for `YYYY-MM-DD`; no Date round-trip needed.
  if (range.from > range.to) {
    throw new ValidationError('from must not be later than to');
  }

  const days = countDaysInclusive(range.from, range.to);
  if (days > MAX_RANGE_DAYS) {
    throw new ValidationError('report range cannot exceed 366 days');
  }

  return {
    from: range.from,
    to: range.to,
    bucketDays: bucketDays ?? 7,
    limit: limit ?? 50,
    includeVoided: includeVoided ?? false,
  };
}
