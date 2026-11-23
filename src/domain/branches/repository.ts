import { PaginationParams } from '../../utils/pagination';
import { BranchListResult } from './entity';

export interface BranchRepository {
  /**
   * List branches inside the resolved tenant scope.
   *
   * `scope` is `req.baseWhere`. The scope's key is `branchId` (the user-facing
   * selector); mapping it onto THIS table's key (`id`) is the data layer's job —
   * a handler must not have to know it, and must not be able to forget it.
   */
  findScoped(params: PaginationParams, scope: Record<string, unknown>): Promise<BranchListResult>;
}
