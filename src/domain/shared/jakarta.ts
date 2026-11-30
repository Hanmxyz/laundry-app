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
 */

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

/** `HH:MM` -> minutes after midnight. Assumes the string was already validated. */
export function hhmmToMinutes(hhmm: string): number {
  const [hour, minute] = hhmm.split(':').map(Number);
  return hour * 60 + minute;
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
