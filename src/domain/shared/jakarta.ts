/**
 * Jakarta business-date and wall-clock helpers.
 *
 * `businessDate` is the date in Asia/Jakarta, computed explicitly with a
 * timezone instead of relying on the process TZ: a server running in UTC would
 * otherwise file every evening transaction after 17:00 Jakarta time under the
 * following day, and the daily report would be wrong in a way nobody notices
 * until month-end.
 *
 * `jakartaMinutesOfDay` feeds the shift-template window matching: a shift is a
 * wall-clock window ("07:00-15:00"), so the resolution must compare against the
 * wall clock in Jakarta, not against UTC minutes.
 *
 * The `shift*` helpers below turn a shift template's `(startTime, endTime)` and
 * a business date into absolute instants. They exist because a close is timed
 * against the moment the shift ENDED, and a midnight-crossing window
 * ("22:00-08:00") makes minute-of-day arithmetic ambiguous: 02:00 is "inside
 * the window" but belongs to the previous business date.
 */

/** Jakarta is a fixed UTC+07:00 offset — no DST, so the offset is exact. */
const JAKARTA_OFFSET_MINUTES = 7 * 60;

/**
 * Indonesian month abbreviations, for text a human reads on paper or an axis.
 *
 * Kept here rather than in the module that first needed it, because the nota
 * and the dashboard chart must agree: `Des` in one place and `Dec` in the other
 * is the kind of inconsistency a shopkeeper notices immediately.
 */
export const MONTH_ABBR_ID = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'Mei',
  'Jun',
  'Jul',
  'Agu',
  'Sep',
  'Okt',
  'Nov',
  'Des',
] as const;

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;

/**
 * Minutes of grace after a shift ends, during which a close is still on time.
 *
 * Inside [endAt, deadlineAt) the close is punctual; at or past `deadlineAt` it
 * is allowed but flagged `late`. There is no upper bound — a close three days
 * late is still a close, just a flagged one.
 */
export const CLOSE_GRACE_MINUTES = 60;

/** The business date for `now`, in Asia/Jakarta: `YYYY-MM-DD`. */
export function jakartaBusinessDate(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

/** Minutes after midnight in Asia/Jakarta for `now`, in [0, 1440). */
export function jakartaMinutesOfDay(now: Date = new Date()): number {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(now);

  const hour = Number(parts.find((part) => part.type === 'hour')?.value ?? '0');
  const minute = Number(parts.find((part) => part.type === 'minute')?.value ?? '0');
  return hour * 60 + minute;
}

/**
 * `DD/MM HH:MM` in Asia/Jakarta, for text a human reads on paper.
 *
 * The nota is printed in Jakarta and read by a cashier standing in the shop, so
 * the stamp is formatted HERE instead of on the device: a phone whose timezone
 * is wrong would print a different hour than the one the server filed the money
 * under, and the two documents would disagree about when a line was paid.
 */
export function jakartaStamp(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Jakarta',
    day: '2-digit',
    month: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(date);

  const pick = (type: string) => parts.find((part) => part.type === type)?.value ?? '00';
  return `${pick('day')}/${pick('month')} ${pick('hour')}:${pick('minute')}`;
}

/** `HH:MM` -> minutes after midnight. Assumes the string was already validated. */
export function hhmmToMinutes(hhmm: string): number {
  const [hour, minute] = hhmm.split(':').map(Number);
  return hour * 60 + minute;
}

/**
 * Read a `@db.Time(0)` column back as `HH:MM`.
 *
 * Prisma hands a MySQL TIME back as a Date anchored at 1970-01-01 in UTC, so the
 * wall clock is read with the UTC getters. Anything else (a local-time getter, a
 * `toISOString().slice(11, 16)` on a shifted value) would move a 15:30 promise
 * by the process timezone offset and print the wrong hour on the nota.
 */
export function timeColumnToHhmm(value: Date): string {
  const hour = String(value.getUTCHours()).padStart(2, '0');
  const minute = String(value.getUTCMinutes()).padStart(2, '0');
  return `${hour}:${minute}`;
}

/**
 * The write side of `timeColumnToHhmm`: `'15:30'` -> the Date a TIME(0) column
 * expects. The anchor day is arbitrary and never stored — only the clock part
 * survives the round trip — but it must be the same anchor the read side
 * assumes, hence UTC midnight of 1970-01-01.
 */
export function hhmmToTimeColumn(hhmm: string): Date {
  return new Date(`1970-01-01T${hhmm}:00.000Z`);
}

/**
 * Whether the wall-clock window [start, end) contains `minutes`.
 *
 * End EARLIER than start is a midnight-crossing window ("22:00-06:00"), which
 * contains a time when it is >= start OR < end. Equal start/end is an empty
 * window and matches nothing.
 */
export function windowContains(start: number, end: number, minutes: number): boolean {
  if (start === end) return false;
  if (start < end) return minutes >= start && minutes < end;
  return minutes >= start || minutes < end;
}

/**
 * Whether two wall-clock windows overlap, honouring midnight crossing.
 *
 * Computed by probing both windows' critical minutes instead of interval
 * algebra: with at most 1440 minutes in a day, a window that crosses midnight
 * is a union of two ordinary intervals, and containment probing is both exact
 * and obviously correct.
 */
export function windowsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  if (aStart === aEnd || bStart === bEnd) return false;

  // Probe minutes inside A: its start, and every minute just after a boundary
  // of B that falls inside A. If any is inside B too, the windows overlap.
  const probes = [aStart];
  for (const boundary of [bStart, bEnd]) {
    const justAfter = (boundary + 1) % 1440;
    if (windowContains(aStart, aEnd, boundary)) probes.push(boundary);
    if (windowContains(aStart, aEnd, justAfter)) probes.push(justAfter);
  }

  return probes.some((minute) => windowContains(bStart, bEnd, minute));
}

/**
 * The instant of a Jakarta wall-clock minute on `date` (`YYYY-MM-DD`).
 *
 * Jakarta has no DST, so a fixed +07:00 offset is exact: the wall clock is UTC
 * plus 420 minutes. The arithmetic is done in UTC on purpose — building the
 * instant from the process clock would file the same shift differently on a
 * server running in UTC and one running in Jakarta.
 *
 * `minutes` may be < 0 or >= 1440 and still rolls the calendar date, which is
 * what lets a midnight-crossing shift be expressed as
 * `jakartaDateAtMinutesUtc(date, start)` plus a duration in minutes.
 */
export function jakartaDateAtMinutesUtc(date: string, minutes: number): Date {
  const [year, month, day] = date.split('-').map(Number);
  const midnightUtc = Date.UTC(year, month - 1, day, 0, 0, 0);
  return new Date(midnightUtc + (minutes - JAKARTA_OFFSET_MINUTES) * MINUTE_MS);
}

/**
 * Length of [start, end) in minutes; a midnight-crossing window wraps.
 *
 * Equal start/end is a zero-length window (0), not a 24-hour one: an empty
 * window matches nothing in `windowContains`, so it must not claim a full day
 * here either.
 */
export function shiftDurationMinutes(start: number, end: number): number {
  return (end - start + 1440) % 1440;
}

/**
 * The business date a shift belongs to: the date its window STARTED (Jakarta).
 *
 * For a midnight-crossing window ("22:00-08:00") the two halves of one physical
 * night must share one business date, otherwise closing "MALAM D" freezes only
 * the pre-midnight half and the post-midnight half is a second, separate close.
 * So a time at 02:00 with window 22:00-08:00 belongs to the PREVIOUS day.
 *
 * A time before a non-crossing window opens (05:00 for 08:00-16:00) belongs to
 * today — that is the shift which is about to start, and there is nothing
 * earlier for it to be.
 */
export function shiftBusinessDate(now: Date, start: number, end: number): string {
  const minutes = jakartaMinutesOfDay(now);
  const crossesMidnight = start > end;
  if (crossesMidnight && minutes < end) {
    // The tail of a window that opened yesterday. Subtracting a fixed 24h is
    // exact here because Jakarta never shifts its offset.
    return jakartaBusinessDate(new Date(now.getTime() - DAY_MS));
  }
  return jakartaBusinessDate(now);
}

/** `date` minus one calendar day, still `YYYY-MM-DD`. */
export function previousBusinessDate(date: string): string {
  return jakartaBusinessDate(new Date(jakartaDateAtMinutesUtc(date, 0).getTime() - DAY_MS));
}

/**
 * Absolute instants for a shift filed under `businessDate`.
 *
 * `endAt` is `startAt` plus the window duration, so a midnight-crossing shift
 * ends on the following calendar day without any modular minute arithmetic.
 * `deadlineAt` is the end of the grace window, i.e. the instant from which a
 * close counts as late.
 *
 * `graceMinutes` comes from the TEMPLATE, not from this module: a branch defines
 * its own window lengths, so a single tolerance cannot describe all of them.
 * The parameter defaults to `CLOSE_GRACE_MINUTES` only so callers that have no
 * template row at hand (reporting, ad-hoc arithmetic) still get the historical
 * one hour instead of having to invent a number.
 */
export function shiftWindow(
  businessDate: string,
  start: number,
  end: number,
  graceMinutes: number = CLOSE_GRACE_MINUTES
): { startAt: Date; endAt: Date; deadlineAt: Date } {
  const startAt = jakartaDateAtMinutesUtc(businessDate, start);
  const endAt = new Date(startAt.getTime() + shiftDurationMinutes(start, end) * MINUTE_MS);
  const deadlineAt = new Date(endAt.getTime() + graceMinutes * MINUTE_MS);
  return { startAt, endAt, deadlineAt };
}
