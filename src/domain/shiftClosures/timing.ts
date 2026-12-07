/**
 * The one close-timing rule, shared by the manual and the auto close.
 *
 * A shift's transactions land inside its own window, so the recap can only be
 * frozen once that window has ENDED — closing at 14:00 a 08:00-16:00 shift
 * would freeze a snapshot that the next two hours of trading silently
 * contradict. Hence the lower bound: `now < endAt` is a 409.
 *
 * There is deliberately NO upper bound. A close three days late is still a
 * legitimate close of a drawer somebody forgot to count; refusing it would
 * leave the shift permanently unclosed and the money unaccounted. Lateness is
 * reported instead of punished: past `endAt + grace` the close succeeds with
 * `late = true`.
 *
 * The grace itself is NOT a module constant — it is `closeGraceMinutes` on the
 * template, because the windows it describes are branch-defined and uneven. A
 * fixed hour is half of a two-hour shift and nothing on a twelve-hour one. The
 * fallback below only covers a template that predates the column.
 *
 * The two usecases call this instead of each rolling its own window check, so
 * the rule cannot drift between the Android "TutupKasir" button and the
 * session-end auto close.
 */
import { ConflictError } from '../../config/errors';
import {
  CLOSE_GRACE_MINUTES,
  hhmmToMinutes,
  previousBusinessDate,
  shiftWindow,
} from '../shared/jakarta';

/** The fields of a shift template this guard needs — nothing else. */
export interface CloseTimingTemplate {
  name: string;
  /** `HH:MM` — window start, inclusive. */
  startTime: string;
  /** `HH:MM` — window end, exclusive. Earlier than start = midnight crossing. */
  endTime: string;
  /** Minutes after `endTime` that still count as on time. Absent = one hour. */
  closeGraceMinutes?: number;
}

/** `minutes` after midnight -> `HH:MM`, rolling past 1440 back onto the clock. */
function minutesToHhmm(minutes: number): string {
  const normalized = ((minutes % 1440) + 1440) % 1440;
  const hour = Math.floor(normalized / 60);
  const minute = normalized % 60;
  return `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}`;
}

/**
 * 409 when the window has not ended; otherwise reports the business date the
 * close is FILED under plus whether it is late.
 *
 * `businessDate` is what the client sent: the date the shift STARTED. A
 * midnight-crossing shift (22:00-08:00) is the one case where a correct client
 * and a naive one disagree — after midnight the naive client stamps the
 * calendar date it is standing on, which is one day too late, and the window it
 * names has not even opened. Rather than dead-ending that close with "not ended
 * yet" for a shift that visibly ended hours ago, the previous occurrence is
 * tried when the window crosses midnight and the previous one has ended; the
 * date actually used comes back in `businessDate` and is what the closure row,
 * its recap and its void check are keyed on.
 *
 * A same-day window is never re-dated: there is no earlier occurrence to fall
 * back to, so an unended window stays a 409.
 */
export function assertCloseAllowed(
  template: CloseTimingTemplate,
  businessDate: string,
  now: Date
): { businessDate: string; late: boolean; endAt: Date; deadlineAt: Date } {
  const start = hhmmToMinutes(template.startTime);
  const end = hhmmToMinutes(template.endTime);
  const grace = template.closeGraceMinutes ?? CLOSE_GRACE_MINUTES;

  const asSent = shiftWindow(businessDate, start, end, grace);
  if (now.getTime() >= asSent.endAt.getTime()) {
    return {
      businessDate,
      late: now.getTime() >= asSent.deadlineAt.getTime(),
      endAt: asSent.endAt,
      deadlineAt: asSent.deadlineAt,
    };
  }

  // The night that opened yesterday. Only a crossing window has one, and it is
  // the shift a post-midnight close is actually about.
  if (start > end) {
    const openedYesterday = previousBusinessDate(businessDate);
    const previous = shiftWindow(openedYesterday, start, end, grace);
    if (now.getTime() >= previous.endAt.getTime()) {
      return {
        businessDate: openedYesterday,
        late: now.getTime() >= previous.deadlineAt.getTime(),
        endAt: previous.endAt,
        deadlineAt: previous.deadlineAt,
      };
    }
  }

  // Name the shift, its window and the first instant a close is accepted, so
  // the operator knows exactly how long to wait instead of retrying blindly.
  const endLabel = minutesToHhmm(end);
  throw new ConflictError(
    `Shift window not ended yet — the shift ${template.name} ` +
      `(${template.startTime}-${template.endTime}) has not ended: its window closes at ` +
      `${endLabel} Jakarta, and a close is accepted from that instant on. Closing ` +
      `mid-shift would freeze a snapshot the rest of the shift contradicts.`
  );
}
