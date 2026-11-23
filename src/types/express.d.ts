/**
 * Express request augmentation — declared ONCE, here.
 *
 * `authenticate` (src/middleware/auth.ts) and `resolveScope`
 * (src/middleware/branchScope.ts) attach three request-scoped values that every
 * downstream handler and repository reads. Declaring them in a single ambient
 * file keeps the middleware honest (`req.user` is genuinely optional — it does
 * not exist until a guard has run) and gives `tsc` one place to check.
 *
 *   req.user              — the authenticated session profile (never present
 *                           on an unguarded route).
 *   req.effectiveBranchId — the resolved tenant scope. `null` means "no branch
 *                           filter" (consolidated view) and is only ever
 *                           produced for a scope_type = ALL user.
 *   req.baseWhere         — the where-fragment repositories merge into their
 *                           list queries: `{ branchId }` or `{}`.
 */
import type { SessionUser } from '../middleware/auth';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user?: SessionUser;
      effectiveBranchId?: number | null;
      baseWhere?: Record<string, unknown>;
    }
  }
}

export {};
