/**
 * Prisma implementation of the promo repository (Android: Promo).
 *
 * `days` is a JSON column; Prisma returns it as a parsed value, and this layer
 * normalises both directions (array in, array out) so the domain never touches
 * JSON directly. Default lists hide INACTIVE promos unless `?status=INACTIVE`.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import {
  CreatePromoInput,
  PromoListResult,
  PromoRecord,
  PromoStatus,
  PromoTargetType,
  PromoType,
  UpdatePromoInput,
} from '../../domain/promos/entity';
import { PromoRepository } from '../../domain/promos/repository';
import { buildOrderBy, buildWhereFilter, clampSortField, PaginationParams } from '../../utils/pagination';

const PROMO_SORT_FIELDS = ['id', 'name', 'createdAt'] as const;

/** A TIME column returns as a Date at epoch; slice the HH:MM out of it. */
function hhmm(value: Date | null): string | null {
  if (value === null) return null;
  return value.toISOString().slice(11, 16);
}

/** A DATE column returns as a Date at UTC midnight; slice YYYY-MM-DD. */
function ymd(value: Date | null): string | null {
  if (value === null) return null;
  return value.toISOString().slice(0, 10);
}

type PromoRow = Prisma.PromoGetPayload<object>;

function toRecord(row: PromoRow): PromoRecord {
  const days = Array.isArray(row.days) ? (row.days as unknown[]).map(String) : [];
  return {
    id: row.id,
    name: row.name,
    type: row.type as PromoType,
    value: row.value.toString(),
    targetType: row.targetType as PromoTargetType,
    targetRef: row.targetRef,
    days,
    timeStart: hhmm(row.timeStart),
    timeEnd: hhmm(row.timeEnd),
    dateStart: ymd(row.dateStart),
    dateEnd: ymd(row.dateEnd),
    isActive: row.isActive,
  };
}

function timeInput(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return new Date(`1970-01-01T${value}:00.000Z`);
}

function dateInput(value: string | null | undefined): Date | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  return new Date(`${value}T00:00:00.000Z`);
}

export class PrismaPromoRepository implements PromoRepository {
  async findMany(params: PaginationParams): Promise<PromoListResult> {
    const scoped = clampSortField(params, PROMO_SORT_FIELDS, 'id');

    // ACTIVE promos only by default; `?status=INACTIVE` reopens retired rows.
    // The `status` filter is CONSUMED HERE (translated into an `isActive`
    // value) and must never fall through to `buildWhereFilter` — a literal
    // `status` key on the Prisma `where` is an unknown argument and the
    // query dies with an opaque 400.
    const requested = String(params.filters?.status ?? '').toUpperCase();
    if (params.filters && 'status' in params.filters) delete params.filters.status;

    const where = buildWhereFilter(scoped, { isActive: true });
    if (requested === 'ACTIVE') where.isActive = true;
    if (requested === 'INACTIVE') where.isActive = false;

    const search = params.search?.trim();
    if (search && params.searchFields.length > 0) {
      where.OR = params.searchFields.map((field) => ({
        [field]: { contains: search },
      }));
    }

    const [rows, total] = await Promise.all([
      prisma.promo.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.promo.count({ where }),
    ]);

    return { items: rows.map(toRecord), total };
  }

  async findById(id: number): Promise<PromoRecord | null> {
    const row = await prisma.promo.findUnique({ where: { id } });
    return row ? toRecord(row) : null;
  }

  async create(input: CreatePromoInput): Promise<PromoRecord> {
    const row = await prisma.promo.create({
      data: {
        name: input.name,
        type: input.type,
        value: input.value,
        targetType: input.targetType,
        targetRef: input.targetRef,
        days: input.days,
        timeStart: timeInput(input.timeStart) ?? null,
        timeEnd: timeInput(input.timeEnd) ?? null,
        dateStart: dateInput(input.dateStart) ?? null,
        dateEnd: dateInput(input.dateEnd) ?? null,
        isActive: input.isActive,
      },
    });
    return toRecord(row);
  }

  async update(id: number, input: UpdatePromoInput): Promise<PromoRecord> {
    const timeStart = timeInput(input.timeStart);
    const timeEnd = timeInput(input.timeEnd);
    const dateStart = dateInput(input.dateStart);
    const dateEnd = dateInput(input.dateEnd);

    const row = await prisma.promo.update({
      where: { id },
      data: {
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.type !== undefined ? { type: input.type } : {}),
        ...(input.value !== undefined ? { value: input.value } : {}),
        ...(input.targetType !== undefined ? { targetType: input.targetType } : {}),
        ...(input.targetRef !== undefined ? { targetRef: input.targetRef } : {}),
        ...(input.days !== undefined ? { days: input.days } : {}),
        ...(timeStart !== undefined ? { timeStart } : {}),
        ...(timeEnd !== undefined ? { timeEnd } : {}),
        ...(dateStart !== undefined ? { dateStart } : {}),
        ...(dateEnd !== undefined ? { dateEnd } : {}),
        ...(input.isActive !== undefined ? { isActive: input.isActive } : {}),
      },
    });
    return toRecord(row);
  }

  async setStatus(id: number, status: PromoStatus): Promise<PromoRecord> {
    const row = await prisma.promo.update({
      where: { id },
      data: { isActive: status === 'ACTIVE' },
    });
    return toRecord(row);
  }

  async existsByName(name: string, exceptId?: number): Promise<boolean> {
    // utf8mb4_unicode_ci already compares case-insensitively.
    const row = await prisma.promo.findFirst({ where: { name }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const promoRepository = new PrismaPromoRepository();
