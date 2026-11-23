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
  email: string;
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
export const USER_FILTER_FIELDS = ['name', 'email', 'status', 'roleId'] as const;

/** Sort keys accepted on GET /api/users; anything else falls back to `id`. */
export const USER_SORT_FIELDS = ['id', 'name', 'email', 'status', 'createdAt', 'updatedAt'] as const;

export interface UserListParams extends PaginationParams {}

export interface UserListResult {
  items: UserRecord[];
  total: number;
}
