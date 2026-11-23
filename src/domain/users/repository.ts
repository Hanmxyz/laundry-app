import { PaginationParams } from '../../utils/pagination';
import { UserListResult } from './entity';

export interface UserRepository {
  /**
   * List users inside the resolved tenant scope.
   *
   * `scope` is `req.baseWhere` (`{ branchId }` or `{}`) and is applied at the
   * BASE of the query, merged by the repository — never re-derived per handler.
   * The projection never includes `password` or `refresh_token`.
   */
  findScoped(params: PaginationParams, scope: Record<string, unknown>): Promise<UserListResult>;
}
