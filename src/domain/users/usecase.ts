import { PaginationParams } from '../../utils/pagination';
import { UserListResult } from './entity';
import { UserRepository } from './repository';

/**
 * Read-only listing for GET /api/users — the tenant-isolation canary.
 *
 * An ALL-scoped user (no header) sees every branch's users; an ALL-scoped user
 * with `X-Branch-Id` sees exactly that branch; a BRANCH-scoped user sees only
 * its own branch no matter what the client sends.
 */
export class ListUsersUsecase {
  constructor(private readonly repo: UserRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<UserListResult> {
    return this.repo.findScoped(params, scope);
  }
}
