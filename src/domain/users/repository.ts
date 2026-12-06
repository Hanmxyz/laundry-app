import { PaginationParams } from '../../utils/pagination';
import { CreateUserInput as CreateUserInputRow, RoleSummary, UserListResult, UserRecord } from './entity';

export interface UserRepository {
  /**
   * List users inside the resolved tenant scope.
   *
   * `scope` is `req.baseWhere` (`{ branchId }` or `{}`) and is applied at the
   * BASE of the query, merged by the repository — never re-derived per handler.
   * The projection never includes `password` or `refresh_token`.
   */
  findScoped(params: PaginationParams, scope: Record<string, unknown>): Promise<UserListResult>;

  /** Insert one user. `input.password` must already be a bcrypt hash. */
  create(input: CreateUserInputRow): Promise<UserRecord>;

  /** Unscoped single lookup with the safe projection (no password). */
  findById(id: number): Promise<UserRecord | null>;

  setStatus(id: number, status: 'ACTIVE' | 'INACTIVE'): Promise<UserRecord>;

  /** Replace the stored bcrypt hash. */
  updatePassword(id: number, hash: string): Promise<void>;

  /**
   * Bump `users.token_version`. Every access token minted before this call
   * carries the previous version and is refused on its next request, so one
   * write invalidates all of that user's sessions.
   */
  incrementTokenVersion(id: number): Promise<void>;

  /** ACTIVE users attached to a branch — blocks deactivating a staffed branch. */
  countActiveByBranch(branchId: number): Promise<number>;

  /** Role lookup by NAME (the seeder owns the names: ADMIN_CABANG, KASIR, ...). */
  findRoleByName(name: string): Promise<RoleSummary | null>;

  /** Role lookup by id — decides scopeType and refuses super-role escalation. */
  findRoleById(id: number): Promise<RoleSummary | null>;

  /** Unique-email probe; `exceptId` lets a future update ignore its own row. */
  existsByEmail(email: string, exceptId?: number): Promise<boolean>;

  /** Unique-username probe — the login identity, checked before every insert. */
  existsByUsername(username: string, exceptId?: number): Promise<boolean>;

  /**
   * Employee lookup for the optional `employeeId` link.
   *
   * `branchId` is the caller's EFFECTIVE branch; `null` means an ALL-scoped
   * caller with no branch selected (no branch constraint). A foreign-branch
   * employee resolves to `null` -> 404, never 403.
   *
   * `name` and `phone` come along because the payroll row is the SOURCE OF
   * TRUTH for them: the usecase inherits both when the client omits them and
   * refuses a disagreeing explicit value. Returning only `{id, branchId}` would
   * force the usecase into a second read it cannot scope.
   */
  findEmployeeForLink(
    employeeId: number,
    branchId: number | null
  ): Promise<{ id: number; branchId: number; name: string; phone: string | null } | null>;

  /** `users.employee_id` is UNIQUE — probe before the insert for a clean 409. */
  existsByEmployeeId(employeeId: number): Promise<boolean>;
}
