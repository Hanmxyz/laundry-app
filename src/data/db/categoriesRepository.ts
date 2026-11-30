import { prisma } from '../../config/database';
import { CategoryRepository } from '../../domain/categories/repository';
import {
  CATEGORY_SORT_FIELDS,
  CategoryRecord,
  CategoryListResult,
  CategoryStatus,
  CreateCategoryInput,
  UpdateCategoryInput,
} from '../../domain/categories/entity';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

export class PrismaCategoryRepository implements CategoryRepository {
  async findMany(params: PaginationParams): Promise<CategoryListResult> {
    // `sort` is interpolated into a Prisma orderBy key, so it is clamped to this
    // table's sortable columns first.
    const scoped = clampSortField(params, CATEGORY_SORT_FIELDS, 'id');

    // INACTIVE rows are hidden by the BASE where. `status` is in the filter
    // whitelist, so `?status=INACTIVE` merges on top of this and reopens them —
    // that is the only way to see a retired row.
    const where = buildWhereFilter(scoped, { status: { not: 'INACTIVE' } });

    const [items, total] = await Promise.all([
      prisma.category.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.category.count({ where }),
    ]);

    return { items: items as CategoryRecord[], total };
  }

  async findById(id: number): Promise<CategoryRecord | null> {
    const row = await prisma.category.findUnique({ where: { id } });
    return (row as CategoryRecord | null) ?? null;
  }

  async create(input: CreateCategoryInput): Promise<CategoryRecord> {
    const row = await prisma.category.create({
      data: {
        code: input.code,
        name: input.name,
        description: input.description ?? null,
        status: 'ACTIVE',
      },
    });
    return row as CategoryRecord;
  }

  async update(id: number, input: UpdateCategoryInput): Promise<CategoryRecord> {
    const row = await prisma.category.update({
      where: { id },
      data: {
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.description !== undefined ? { description: input.description } : {}),
      },
    });
    return row as CategoryRecord;
  }

  async setStatus(id: number, status: CategoryStatus): Promise<CategoryRecord> {
    const row = await prisma.category.update({ where: { id }, data: { status } });
    return row as CategoryRecord;
  }

  async existsByCode(code: string, exceptId?: number): Promise<boolean> {
    const row = await prisma.category.findUnique({ where: { code }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }

  async existsByName(name: string): Promise<boolean> {
    // The column is utf8mb4_unicode_ci, so this comparison is already
    // case-insensitive — a KATEGORI promo target typed in any case matches.
    const row = await prisma.category.findFirst({ where: { name }, select: { id: true } });
    return row !== null;
  }
}

export const categoriesRepository = new PrismaCategoryRepository();
