/**
 * Shift template domain types.
 *
 * A shift template is a named TIME WINDOW per branch (Android: Shift — nama,
 * jamMulai, jamSelesai). It is never opened or closed: when an order is written
 * the server resolves which ACTIVE template's window contains the current
 * Jakarta wall-clock time and stamps the nota with it.
 *
 * TENANT-SCOPED: every row belongs to exactly one branch. `branchId` is never
 * accepted from a payload — it comes from the session via `resolveScope`.
 */

/** Times are handled on the wire as `HH:MM` strings, never Date objects. */
export interface ShiftTemplateRecord {
  id: number;
  /** The owning branch. Always present — the column is NOT NULL. */
  branchId: number;
  name: string;
  /** `HH:MM` — window start, inclusive. */
  startTime: string;
  /** `HH:MM` — window end, exclusive. Earlier than start = midnight crossing. */
  endTime: string;
  /**
   * Minutes after `endTime` that still count as an ON-TIME close. Belongs to
   * the template because a branch's windows are not the same length: one hour
   * of tolerance is half a two-hour shift and barely a coffee break on a
   * twelve-hour one. 0 = punctual only.
   */
  closeGraceMinutes: number;
  isActive: boolean;
  createdAt: Date;
  updatedAt: Date;
}

export interface ShiftTemplateListResult {
  items: ShiftTemplateRecord[];
  total: number;
}

/** Row the repository writes. `branchId` is resolved from the SESSION. */
export interface CreateShiftTemplateInput {
  branchId: number;
  name: string;
  startTime: string;
  endTime: string;
  /** Omitted = the schema default (60). */
  closeGraceMinutes?: number;
}

/** Every field optional; the branch is never updatable — a row cannot change tenant. */
export interface UpdateShiftTemplateInput {
  name?: string;
  startTime?: string;
  endTime?: string;
  closeGraceMinutes?: number;
}
