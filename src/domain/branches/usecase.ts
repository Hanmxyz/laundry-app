import { PaginationParams } from '../../utils/pagination';
import { BranchListResult } from './entity';
import { BranchRepository } from './repository';

/**
 * Read-only listing for GET /api/branches — the central office's "profile list"
 * and a branch user's single own-branch row.
 *
 * The scope is passed straight through to the repository and applied at the
 * base of the query, so a handler cannot accidentally issue an unscoped list.
 */
export class ListBranchesUsecase {
  constructor(private readonly repo: BranchRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<BranchListResult> {
    return this.repo.findScoped(params, scope);
  }
}
