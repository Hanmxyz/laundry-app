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
}

/** Every field optional; the branch is never updatable — a row cannot change tenant. */
export interface UpdateShiftTemplateInput {
  name?: string;
  startTime?: string;
  endTime?: string;
}
