/**
 * Tenant-scope helpers shared by every branch-owned module.
 *
 * The rule these two functions encode is the whole point of Phase 3B: a WRITE
 * must target a branch that came from the SESSION, and a central-office
 * (`scope_type = ALL`) user who has not selected a branch must be told to
 * select one — never silently written into a NULL branch.
 *
 * `req.effectiveBranchId` is produced by `resolveScope`
 * (src/middleware/branchScope.ts): for a BRANCH-scoped user it is always their
 * own `users.branch_id` (a client-supplied value is ignored entirely); for an
 * ALL-scoped user it is the `X-Branch-Id` / `?branchId=` selection, or `null`
 * for the consolidated view.
 */
import { ValidationError } from '../../config/errors';

/** The branch a write is allowed to target, derived from the session only. */
export interface WriteScope {
  scopeType: 'ALL' | 'BRANCH';
  /** `null` only for an ALL-scoped caller that has selected no branch. */
  branchId: number | null;
}

/**
 * Build the write scope from the authenticated session.
 *
 * A BRANCH-scoped caller is pinned to its own branch even if `resolveScope`
 * somehow handed over a different effective id — the session wins, always.
 */
export function toWriteScope(
  caller: { scopeType: 'ALL' | 'BRANCH'; branchId: number | null },
  effectiveBranchId: number | null
): WriteScope {
  if (caller.scopeType === 'BRANCH') {
    return { scopeType: 'BRANCH', branchId: caller.branchId };
  }
  return { scopeType: 'ALL', branchId: effectiveBranchId };
}

/**
 * The branch a write must land in. Throws a 400 when a central-office caller
 * has not selected one.
 *
 * A 400 (not a 403) is deliberate: nothing is forbidden here — the request is
 * simply incomplete. The message tells the operator exactly what to send.
 */
export function requireWriteBranchId(scope: WriteScope, subject: string): number {
  if (typeof scope.branchId === 'number' && Number.isInteger(scope.branchId) && scope.branchId > 0) {
    return scope.branchId;
  }

  throw new ValidationError(
    `Select a branch before ${subject}: send the X-Branch-Id header (or ?branchId=) with a valid branch id. ` +
      'A record is never written without a branch.'
  );
}

/**
 * The branch a READ applies to, or null for the consolidated (all-branches)
 * view. Reads may aggregate across branches — writes never: a write always
 * needs `requireWriteBranchId`, because a record must land in exactly one
 * branch.
 *
 * `null` only ever happens for an ALL-scoped caller that has selected no
 * branch (the "Pusat" profile). A BRANCH-scoped caller always resolves to
 * its own branch — it can never receive consolidated data, because
 * `toWriteScope` pins it before this helper runs.
 */
export function optionalReadBranchId(scope: WriteScope): number | null {
  if (typeof scope.branchId === 'number' && Number.isInteger(scope.branchId) && scope.branchId > 0) {
    return scope.branchId;
  }
  return null;
}
