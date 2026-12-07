/**
 * The business date of a sale is the date the SHIFT opened, not the calendar
 * date on the wall.
 *
 * A 22:00-08:00 shift trades across midnight, so between 00:00 and 08:00 the two
 * dates disagree. Stamping the calendar date there splits one night of takings
 * over two dates: the drawer recap of the shift misses every sale after
 * midnight, and the close is filed under a date whose window has not even
 * opened yet. `shiftBusinessDate` is the one place that decides, and it is
 * wired into order creation — this suite pins the rule itself, with fixed
 * instants so it never depends on the clock the tests happen to run at.
 */
import { describe, expect, it } from 'vitest';

import { previousBusinessDate, shiftBusinessDate } from '../domain/shared/jakarta';

const NIGHT_START = 22 * 60; // 22:00
const NIGHT_END = 8 * 60; // 08:00 — crosses midnight
const MORNING_START = 7 * 60;
const MORNING_END = 15 * 60; // 07:00-15:00 — does not cross

/** A Jakarta wall-clock instant, written the way an operator reads it. */
const jakarta = (date: string, time: string): Date => new Date(`${date}T${time}:00.000+07:00`);

describe('shiftBusinessDate — the date the shift opened', () => {
  it('files the post-midnight half of a night shift under the day it opened', () => {
    // 02:00 on the 8th, four hours into a shift that opened at 22:00 on the 7th.
    expect(shiftBusinessDate(jakarta('2026-12-08', '02:00'), NIGHT_START, NIGHT_END)).toBe('2026-12-07');
    expect(shiftBusinessDate(jakarta('2026-12-08', '07:59'), NIGHT_START, NIGHT_END)).toBe('2026-12-07');
  });

  it('files the evening half of the same night shift under the same date', () => {
    // 23:30 on the 7th — the shift is four hours old, same business date.
    expect(shiftBusinessDate(jakarta('2026-12-07', '23:30'), NIGHT_START, NIGHT_END)).toBe('2026-12-07');
    expect(shiftBusinessDate(jakarta('2026-12-07', '22:00'), NIGHT_START, NIGHT_END)).toBe('2026-12-07');
  });

  it('hands the date over at the shift end, not at midnight', () => {
    // 08:00 is the first minute that belongs to the NEXT night's shift: the one
    // that opened the day before is over, and no window contains this instant.
    expect(shiftBusinessDate(jakarta('2026-12-08', '08:00'), NIGHT_START, NIGHT_END)).toBe('2026-12-08');
    expect(shiftBusinessDate(jakarta('2026-12-08', '21:59'), NIGHT_START, NIGHT_END)).toBe('2026-12-08');
  });

  it('leaves a same-day window on the calendar date', () => {
    expect(shiftBusinessDate(jakarta('2026-12-08', '07:00'), MORNING_START, MORNING_END)).toBe('2026-12-08');
    expect(shiftBusinessDate(jakarta('2026-12-08', '14:59'), MORNING_START, MORNING_END)).toBe('2026-12-08');
  });

  it('survives a month and a year boundary', () => {
    expect(shiftBusinessDate(jakarta('2026-03-01', '03:00'), NIGHT_START, NIGHT_END)).toBe('2026-02-28');
    expect(shiftBusinessDate(jakarta('2026-01-01', '03:00'), NIGHT_START, NIGHT_END)).toBe('2025-12-31');
  });
});

describe('previousBusinessDate', () => {
  it('steps back one calendar day, including across month and year boundaries', () => {
    expect(previousBusinessDate('2026-12-08')).toBe('2026-12-07');
    expect(previousBusinessDate('2026-03-01')).toBe('2026-02-28');
    expect(previousBusinessDate('2026-01-01')).toBe('2025-12-31');
    // A leap day is a calendar day like any other.
    expect(previousBusinessDate('2028-03-01')).toBe('2028-02-29');
  });

  it('agrees with the close rule: a 02:00 close files under the previous calendar date', () => {
    const now = jakarta('2026-12-08', '02:00');
    expect(shiftBusinessDate(now, NIGHT_START, NIGHT_END)).toBe(previousBusinessDate('2026-12-08'));
  });
});
