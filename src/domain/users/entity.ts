/**
 * User domain types for the Phase 1 READ-ONLY listing.
 *
 * There is deliberately no `password` and no `refreshToken` field: the
 * repository must not even read those columns, so a leak is impossible by
 * construction rather than by remembering to delete a key before serializing.
 */
import { PaginationParams } from '../../utils/pagination';

export interface UserBranchSummary {
  id: number;
  code: string;
  name: string;
}

export interface UserRoleSummary {
  id: number;
  name: string;
  isSuper: boolean;
  scopeType: string;
}

export interface UserRecord {
  id: number;
  branchId: number | null;
  employeeId: number | null;
  name: string;
  /** Login identity. NULL only on rows that predate the username migration. */
  username: string | null;
  /** Optional — a counter-provisioned cashier has no address. */
  email: string | null;
  phone: string | null;
  status: string;
  roleId: number | null;
  createdAt: Date;
  updatedAt: Date;
  branch: UserBranchSummary | null;
  role: UserRoleSummary | null;
}

/**
 * Query keys a client may turn into an exact-match filter on GET /api/users.
 *
 * `branchId` is DELIBERATELY ABSENT. It is the tenant selector, and it is
 * resolved by `resolveScope` from the session (or, for an ALL-scoped user only,
 * from `X-Branch-Id`). If it were whitelisted here, a BRANCH-scoped user could
 * send `?branchId=<another branch>` and the query-param filter would be merged
 * ON TOP of the injected scope, silently overriding it — the exact cross-tenant
 * read this whole design exists to prevent.
 */
export const USER_FILTER_FIELDS = ['name', 'username', 'email', 'status', 'roleId'] as const;

/** Sort keys accepted on GET /api/users; anything else falls back to `id`. */
export const USER_SORT_FIELDS = [
  'id',
  'name',
  'username',
  'email',
  'status',
  'createdAt',
  'updatedAt',
] as const;

export interface UserListParams extends PaginationParams {}

export interface UserListResult {
  items: UserRecord[];
  total: number;
}

/**
 * The caller's resolved data scope, handed to the write usecases by the handler.
 *
 * It is derived from the SESSION (`req.user`), never from the request body, so a
 * client cannot widen its own reach by sending a different `branchId`.
 */
export interface CallerScope {
  userId: number;
  scopeType: 'ALL' | 'BRANCH';
  branchId: number | null;
  /**
   * The branch `resolveScope` resolved for THIS request: a BRANCH caller's own
   * branch, or an ALL caller's `X-Branch-Id` selection, or `null` for the
   * consolidated view.
   *
   * It differs from `branchId` in exactly one case — an ALL-scoped caller that
   * has selected a branch — and that is the case the `employeeId` link needs:
   * the employee lookup must be confined to the branch the caller is working in,
   * not to the branch the caller is employed by (which is none).
   */
  effectiveBranchId?: number | null;
}

/** Row written by the repository. `password` is ALREADY a bcrypt hash here. */
export interface CreateUserInput {
  name: string;
  /** The login identity; the usecase normalises it before it reaches here. */
  username: string;
  /** Optional. Never synthesised from the username — a fake address is a lie. */
  email: string | null;
  password: string;
  phone?: string | null;
  roleId: number;
  branchId: number | null;
  /**
   * Optional link to the payroll row this login belongs to. `users.employee_id`
   * is UNIQUE, so at most one account per employee; the usecase proves the
   * employee exists inside the caller's branch before this is set.
   */
  employeeId?: number | null;
}

/** Role shape needed to decide scope and to refuse super-role escalation. */
export interface RoleSummary {
  id: number;
  name: string;
  isSuper: boolean;
  scopeType: string;
}

export interface CreateUserResult {
  user: UserRecord;
  /** Present ONLY when the server generated the password for this response. */
  temporaryPassword?: string;
}
