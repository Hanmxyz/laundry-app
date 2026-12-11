/**
 * The pickup promise rendered as the text the nota prints.
 *
 * WHY THIS IS SERVER-SIDE
 *
 * The nota is read on paper by a cashier and a customer standing in the shop,
 * so the string that goes on it is produced here — the same reasoning that puts
 * `LUNAS 08/12 22:46` in `settlementLabel` instead of letting the device format
 * `settledAt`. An Android build that re-derived the month name would be a
 * second, silent source of truth: `Des` here and `Dec` there is a difference the
 * shopkeeper notices on the first reprint.
 *
 * WHAT IT IS NOT
 *
 * It is display text, not a wire value. The machine-readable triple stays in
 * `pickupDate` (`YYYY-MM-DD`), `pickupSlot` (`PAGI`/`SORE`/`MALAM`) and
 * `pickupTime` (`HH:MM`), so a client that needs to sort, filter or diff a
 * schedule never parses this string. The nota prints `Diambil : ` + this label.
 *
 * The slot is a NAMED WINDOW, not a clock time: the shop promises a morning, an
 * afternoon or an evening. `time` is the separate, optional exact hour the
 * cashier agreed to — `Diambil : 12 Des, Sore 15:30` — and is printed only when
 * one was actually promised. Inventing an hour from the slot would claim a
 * precision the data does not have.
 */

import { MONTH_ABBR_ID } from '../shared/jakarta';
import type { PickupSlot } from './entity';

/** How each window is spelled on paper — title case, never the enum's shouting. */
const SLOT_LABEL: Record<PickupSlot, string> = {
  PAGI: 'Pagi',
  SORE: 'Sore',
  MALAM: 'Malam',
};

/**
 * `('2026-12-14', 'SORE')` -> `'14 Des, Sore'`.
 * `('2026-12-14', 'SORE', '15:30')` -> `'14 Des, Sore 15:30'`.
 *
 * The date is already a validated `YYYY-MM-DD` calendar day (the payload schema
 * rejects `2027-02-30` and anything carrying a time), so it is split rather than
 * parsed through `Date`: going through a `Date` would drag the process timezone
 * back in, and a server running in UTC would print the previous day for a
 * Jakarta midnight. Day and month are read off the string's own digits.
 *
 * `time` is passed through verbatim — it is already validated `HH:MM` and needs
 * no reformatting, only a separator.
 */
export function pickupLabel(date: string, slot: PickupSlot, time?: string | null): string {
  const [year, month, day] = date.split('-');
  const monthName = MONTH_ABBR_ID[Number(month) - 1] ?? month;
  const dayNumber = Number(day);
  const dayText = String(dayNumber);

  // `year` is intentionally unused in the label: a pickup promise is days, not
  // years, away from the nota it is printed on, so the year would be noise on a
  // 58mm line. It is destructured anyway to keep the split self-documenting.
  void year;

  const window = `${dayText} ${monthName}, ${SLOT_LABEL[slot]}`;
  return time ? `${window} ${time}` : window;
}
