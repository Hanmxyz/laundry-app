import { prisma } from '../../config/database';
import { BranchRepository } from '../../domain/branches/repository';
import { BRANCH_SORT_FIELDS, BranchListResult, BranchRecord } from '../../domain/branches/entity';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

export class PrismaBranchRepository implements BranchRepository {
  async findScoped(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<BranchListResult> {
    // `sort` comes from the query string and is interpolated into a Prisma
    // orderBy key, so it is clamped to this table's sortable columns first.
    const scoped = clampSortField(params, BRANCH_SORT_FIELDS, 'id');

    // Translate the user-facing selector onto this table's own key. `branches`
    // is identified by `id`, so `req.baseWhere = { branchId: 4 }` means "branch
    // number 4", i.e. `id = 4`. A BRANCH-scoped user therefore sees exactly one
    // row and an ALL-scoped user without a header sees every ACTIVE branch.
    const scopeWhere: Record<string, unknown> = {};
    if (typeof scope.branchId === 'number') scopeWhere.id = scope.branchId;

    // `status: 'ACTIVE'` sits in the base, so the "ACTIVE only" contract holds
    // for every scope; it is applied before any client filter is merged. Note
    // that `status` is deliberately not in BRANCH_FILTER_FIELDS, so a client
    // cannot merge its own status filter on top and reopen inactive branches.
    const where = buildWhereFilter(scoped, { ...scopeWhere, status: 'ACTIVE' });

    const [items, total] = await Promise.all([
      prisma.branch.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.branch.count({ where }),
    ]);

    return { items: items as BranchRecord[], total };
  }
}

export const branchRepository = new PrismaBranchRepository();
