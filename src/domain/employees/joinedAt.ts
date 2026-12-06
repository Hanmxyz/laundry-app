/**
 * The `joinedAt` window, in ONE place.
 *
 * Both the Zod layer (`validation.ts`) and the domain layer (`usecase.ts`) must
 * agree on what a plausible hire date is, and the only way to guarantee they
 * agree is to have a single implementation. A future hire date is a PLAN, not a
 * typo — a cashier is routinely onboarded days or weeks before their first
 * shift — but an unbounded date (1999-12-31, 2099-01-01) is a data-entry error
 * that corrupts every tenure report built on this column.
 *
 * The column is `@db.Date`, so the comparison is done at UTC day precision:
 * the hours on the incoming timestamp must not decide whether the record is
 * accepted. All arithmetic goes through `Date.UTC(...)` rather than local-time
 * getters, so a server in WIB (UTC+7) and CI in UTC agree on the boundary.
 */

/** Earliest plausible hire date. Anything older is a typo, not a record. */
export const JOINED_AT_MIN_ISO = '2000-01-01';

/** How far ahead a hire may be planned. Onboarding a cashier before their first shift is normal. */
export const JOINED_AT_MAX_DAYS_AHEAD = 180;

const MS_PER_DAY = 86_400_000;

/** Floor a Date to UTC midnight — the column is DATE precision, so hours must not matter. */
export function startOfUtcDay(value: Date): number {
  return Date.UTC(value.getUTCFullYear(), value.getUTCMonth(), value.getUTCDate());
}

/** Latest acceptable hire day, as UTC-midnight epoch ms: startOfUtcDay(now) + 180 days. */
export function joinedAtMaxTime(now: Date = new Date()): number {
  return startOfUtcDay(now) + JOINED_AT_MAX_DAYS_AHEAD * MS_PER_DAY;
}

/** Earliest acceptable hire day, as UTC-midnight epoch ms. */
export function joinedAtMinTime(): number {
  // Parsed as UTC midnight because the ISO string carries no time and JS treats
  // a date-only string as UTC — the same instant `startOfUtcDay` would produce.
  return Date.parse(`${JOINED_AT_MIN_ISO}T00:00:00.000Z`);
}

/** True when the value falls inside the window, inclusive at both ends. */
export function isJoinedAtWithinWindow(value: Date, now: Date = new Date()): boolean {
  const day = startOfUtcDay(value);
  return day >= joinedAtMinTime() && day <= joinedAtMaxTime(now);
}
