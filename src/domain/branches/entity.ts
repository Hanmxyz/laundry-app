/** Branch domain types — read-only in Phase 1 (provisioning arrives in Phase 2). */

export interface BranchRecord {
  id: number;
  code: string;
  name: string;
  address: string | null;
  phone: string | null;
  isCentral: boolean;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/**
 * Query keys a client may turn into an exact-match filter on GET /api/branches.
 *
 * `status` is deliberately NOT here: this endpoint's contract is "ACTIVE
 * branches only", and a whitelisted status filter would be merged on top of the
 * forced `status: 'ACTIVE'` and silently reopen inactive branches.
 */
export const BRANCH_FILTER_FIELDS = ['code', 'name', 'isCentral'] as const;

/** Sort keys accepted on GET /api/branches; anything else falls back to `id`. */
export const BRANCH_SORT_FIELDS = ['id', 'code', 'name', 'createdAt', 'updatedAt'] as const;

export interface BranchListResult {
  items: BranchRecord[];
  total: number;
}
