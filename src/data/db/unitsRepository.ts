import { prisma } from '../../config/database';
import { UnitRepository } from '../../domain/units/repository';
import {
  UNIT_SORT_FIELDS,
  UnitRecord,
  UnitListResult,
  UnitStatus,
  CreateUnitInput,
  UpdateUnitInput,
} from '../../domain/units/entity';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

export class PrismaUnitRepository implements UnitRepository {
  async findMany(params: PaginationParams): Promise<UnitListResult> {
    // `sort` is interpolated into a Prisma orderBy key, so it is clamped to this
    // table's sortable columns first.
    const scoped = clampSortField(params, UNIT_SORT_FIELDS, 'id');

    // INACTIVE rows are hidden by the BASE where. `status` is in the filter
    // whitelist, so `?status=INACTIVE` merges on top of this and reopens them —
    // that is the only way to see a retired row.
    const where = buildWhereFilter(scoped, { status: { not: 'INACTIVE' } });

    const [items, total] = await Promise.all([
      prisma.unit.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.unit.count({ where }),
    ]);

    return { items: items as UnitRecord[], total };
  }

  async findById(id: number): Promise<UnitRecord | null> {
    const row = await prisma.unit.findUnique({ where: { id } });
    return (row as UnitRecord | null) ?? null;
  }

  async create(input: CreateUnitInput): Promise<UnitRecord> {
    const row = await prisma.unit.create({
      data: {
        code: input.code,
        name: input.name,
        status: 'ACTIVE',
      },
    });
    return row as UnitRecord;
  }

  async update(id: number, input: UpdateUnitInput): Promise<UnitRecord> {
    const row = await prisma.unit.update({
      where: { id },
      data: {
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
      },
    });
    return row as UnitRecord;
  }

  async setStatus(id: number, status: UnitStatus): Promise<UnitRecord> {
    const row = await prisma.unit.update({ where: { id }, data: { status } });
    return row as UnitRecord;
  }

  async existsByCode(code: string, exceptId?: number): Promise<boolean> {
    const row = await prisma.unit.findUnique({ where: { code }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }
}

export const unitsRepository = new PrismaUnitRepository();
