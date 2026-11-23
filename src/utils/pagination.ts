import { Prisma } from '@prisma/client';

export interface PaginationParams {
  page: number;
  limit: number;
  skip: number;
  take: number;
  search: string;
  sort: string;
  sortDir: 'asc' | 'desc';
  searchFields: string[];
  /** Extra exact-match filters extracted from query params (e.g. status, customerId). */
  filters?: Record<string, any>;
  /**
   * Per-request extra base where merged into the list query (e.g. the
   * effective `branchId` scope injected by the branchScope middleware via
   * `req.baseWhere`). Injected by the HTTP layer, never parsed from query params.
   */
  extraBase?: Record<string, any>;
}

export interface PaginationQuery {
  page?: string | number;
  limit?: string | number;
  search?: string;
  sort?: string;
  sortDir?: string;
}

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;

/**
 * Well-known names reserved as pagination/search/sort controls.
 * Any query param NOT in this set is treated as an exact-match filter (e.g.
 * `?branchId=5` → `filters: { branchId: 5 }`).
 */
const RESERVED_PARAMS = new Set(['page', 'limit', 'search', 'sort', 'sortdir']);

export function parsePagination(
  query: PaginationQuery,
  searchFields: string[] = [],
  defaultSort = 'createdAt',
  defaultSortDir: 'asc' | 'desc' = 'desc',
  filterFields?: string[]
): PaginationParams {
  const page = Math.max(1, parseInt(String(query.page ?? DEFAULT_PAGE), 10) || DEFAULT_PAGE);
  const limit = Math.min(
    MAX_LIMIT,
    Math.max(1, parseInt(String(query.limit ?? DEFAULT_LIMIT), 10) || DEFAULT_LIMIT)
  );
  const search = (query.search ?? '').trim();
  const sort = (query.sort ?? defaultSort).trim();
  const sortDir: 'asc' | 'desc' =
    String(query.sortDir ?? defaultSortDir).toLowerCase() === 'asc' ? 'asc' : 'desc';

  // Extract extra query params as exact-match filters.
  // If filterFields is provided, only those keys become filters (whitelist).
  // If not provided, every non-reserved param with a truthy value becomes a filter.
  const filters: Record<string, any> = {};
  const allowed = filterFields ? new Set(filterFields.map((f) => f.toLowerCase())) : undefined;

  for (const [rawKey, rawVal] of Object.entries(query)) {
    const key = rawKey.toLowerCase();
    if (RESERVED_PARAMS.has(key)) continue;
    if (allowed && !allowed.has(key)) continue;
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;

    // Try numeric conversion for Prisma Int fields
    const num = Number(rawVal);
    filters[rawKey] = Number.isNaN(num) ? rawVal : num;
  }

  return {
    page,
    limit,
    skip: (page - 1) * limit,
    take: limit,
    search,
    sort,
    sortDir,
    searchFields,
    ...(Object.keys(filters).length > 0 ? { filters } : {}),
  };
}

/**
 * Builds a Prisma `where` clause with a partial search on the given fields,
 * merged on top of an optional base where (which is where the injected branch
 * scope lives).
 */
export function buildWhereFilter(
  params: PaginationParams,
  baseWhere: Prisma.Sql | Record<string, any> = {}
): Record<string, any> {
  const where: Record<string, any> = { ...(baseWhere as object) };

  // Merge exact-match filters from query params (e.g. { status: 'ACTIVE' })
  if (params.filters) {
    Object.assign(where, params.filters);
  }

  if (params.search && params.searchFields.length > 0) {
    const term = params.search;
    // WHY NO `mode: 'insensitive'`:
    // Prisma's `mode` option is NOT supported on MySQL / MariaDB — it makes the
    // query fail with "Unknown argument `mode`". The VARCHAR columns of this
    // database are `utf8mb4_unicode_ci`, which is already case-insensitive
    // (`'Koper' = 'koper'` → 1), so a plain `contains` is case-insensitive here.
    where.OR = params.searchFields.map((field) => ({
      [field]: { contains: term },
    }));
  }

  return where;
}

export function buildOrderBy(params: PaginationParams): Record<string, 'asc' | 'desc'> {
  return { [params.sort]: params.sortDir };
}

/**
 * Constrain `params.sort` to a per-route whitelist.
 *
 * `sort` arrives from the query string, and `buildOrderBy` interpolates it
 * straight into a Prisma `orderBy` key. Without a whitelist, `?sort=<any column>`
 * makes the database order by a column the endpoint never intended to expose
 * (and it errors with an opaque Prisma message on a column that does not exist).
 * An unknown value silently falls back to `fallback` rather than 400-ing, so a
 * stale client bookmark keeps working.
 */
export function clampSortField(
  params: PaginationParams,
  allowed: readonly string[],
  fallback: string
): PaginationParams {
  if (allowed.includes(params.sort)) return params;
  return { ...params, sort: fallback };
}

export function getPaginationMeta(params: PaginationParams, total: number) {
  const totalPages = Math.ceil(total / params.limit) || 0;
  return {
    page: params.page,
    limit: params.limit,
    total,
    totalPages,
  };
}
