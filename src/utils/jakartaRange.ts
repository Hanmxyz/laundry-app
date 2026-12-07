/**
 * Jakarta day-boundary helpers for DATE-RANGE queries.
 *
 * A date in this API is a Jakarta calendar day, not a UTC day. A movement
 * written at 00:30 Jakarta is stored as 17:30Z of the PREVIOUS day, so a range
 * built with `new Date('2026-11-01')` would silently file it under October.
 * Every `from`/`to` filter on a timestamp column must therefore be expressed as
 * a `+07:00` instant, which is what these two helpers do.
 *
 * Kept in `utils` rather than in one repository: both the movement history
 * (`branchStockRepository`) and the stock movement report need the exact same
 * boundary, and a copy of the arithmetic in each file is how two reports start
 * disagreeing about where a day begins.
 */

/** The first instant of the Jakarta day `date` (`YYYY-MM-DD`). */
export function jakartaDayStart(date: string): Date {
  return new Date(`${date}T00:00:00.000+07:00`);
}

/** The last instant of the Jakarta day `date` (`YYYY-MM-DD`). */
export function jakartaDayEnd(date: string): Date {
  return new Date(`${date}T23:59:59.999+07:00`);
}

/** Inclusive day count of the range, both endpoints counted. */
export function inclusiveDayCount(from: string, to: string): number {
  const start = Date.parse(`${from}T00:00:00.000Z`);
  const end = Date.parse(`${to}T00:00:00.000Z`);
  return Math.floor((end - start) / 86_400_000) + 1;
}
