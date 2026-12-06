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

/** Statuses a branch may be moved to through PATCH /api/branches/:id/status. */
export type BranchStatus = 'ACTIVE' | 'INACTIVE';

/** Fields accepted when creating a branch. */
export interface CreateBranchInput {
  code: string;
  name: string;
  address?: string | null;
  phone?: string | null;
  /**
   * Accepted for completeness only. The usecases force `false`: the central
   * office row is a singleton owned by the seeder, never by the API.
   */
  isCentral?: boolean;
}

/**
 * Fields accepted when updating a branch.
 *
 * `isCentral` is absent by design — see UpdateBranchUsecase.
 */
export interface UpdateBranchInput {
  code?: string;
  name?: string;
  address?: string | null;
  phone?: string | null;
}

/** The admin account provisioned together with a branch. */
export interface ProvisionBranchAdminInput {
  name: string;
  email: string;
  /**
   * Login identity for the branch admin. Omitted -> derived from the email's
   * local part, which is what the central office already types.
   */
  username?: string;
  phone?: string | null;
  /** Omitted -> the server generates a temporary password and returns it once. */
  password?: string;
}

export interface CreateBranchWithAdminInput {
  branch: CreateBranchInput;
  admin: ProvisionBranchAdminInput;
}

/** Safe projection of the freshly created admin — never a password field. */
export interface ProvisionedAdminRecord {
  id: number;
  name: string;
  username: string | null;
  email: string | null;
  branchId: number | null;
  roleId: number | null;
  status: string;
}

export interface CreateBranchWithAdminResult {
  branch: BranchRecord;
  admin: ProvisionedAdminRecord;
  /** Present ONLY when the server generated the password for this response. */
  temporaryPassword?: string;
}
