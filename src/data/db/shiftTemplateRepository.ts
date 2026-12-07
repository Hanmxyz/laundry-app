/**
 * Prisma implementation of the shift-template repository.
 *
 * Time columns are `TIME(0)` in MySQL, which the driver hands back as strings
 * like "07:00:00" — the view trims them to the wire's `HH:MM` form. Window
 * arithmetic (midnight crossing, overlap) lives in `src/domain/shared/jakarta.ts`;
 * this file only fetches rows and never interprets them.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { ConflictError } from '../../config/errors';
import {
  CreateShiftTemplateInput,
  ShiftTemplateListResult,
  ShiftTemplateRecord,
  UpdateShiftTemplateInput,
} from '../../domain/shiftTemplates/entity';
import { ShiftTemplateRepository } from '../../domain/shiftTemplates/repository';
import { hhmmToMinutes, windowContains } from '../../domain/shared/jakarta';
import { buildOrderBy, buildWhereFilter, clampSortField, PaginationParams } from '../../utils/pagination';

const SORT_FIELDS = ['id', 'name', 'startTime', 'endTime', 'isActive', 'createdAt'] as const;

/**
 * "07:00:00" -> "07:00". MySQL TIME arrives as a string ("07:00:00") or a Date
 * depending on the driver; normalise both to `HH:MM`. A Date holds the time in
 * UTC (the repository writes `1970-01-01T<HH:MM>Z`), so the UTC clock fields
 * are the wall clock, not the local ones.
 */
function toHhmm(value: unknown): string {
  if (value instanceof Date) {
    const hour = String(value.getUTCHours()).padStart(2, '0');
    const minute = String(value.getUTCMinutes()).padStart(2, '0');
    return `${hour}:${minute}`;
  }
  return String(value).slice(0, 5);
}

function toRecord(row: Prisma.ShiftTemplateGetPayload<object>): ShiftTemplateRecord {
  return {
    id: row.id,
    branchId: row.branchId,
    name: row.name,
    startTime: toHhmm(row.startTime),
    endTime: toHhmm(row.endTime),
    closeGraceMinutes: row.closeGraceMinutes,
    isActive: row.isActive,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Turn a MySQL unique-constraint failure into the 409 the API contract promises. */
function translateUniqueViolation(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    throw new ConflictError('A shift with that name already exists in this branch');
  }
  throw err;
}

export class PrismaShiftTemplateRepository implements ShiftTemplateRepository {
  async findScoped(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<ShiftTemplateListResult> {
    const scoped = clampSortField(params, SORT_FIELDS, 'startTime');

    const scopeWhere: Record<string, unknown> = {};
    if (typeof scope.branchId === 'number') scopeWhere.branchId = scope.branchId;

    const where = buildWhereFilter(scoped, scopeWhere);

    const [items, total] = await Promise.all([
      prisma.shiftTemplate.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.shiftTemplate.count({ where }),
    ]);

    return { items: items.map(toRecord), total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<ShiftTemplateRecord | null> {
    const where: Prisma.ShiftTemplateWhereInput = { id };
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.shiftTemplate.findFirst({ where });
    return row ? toRecord(row) : null;
  }

  async create(input: CreateShiftTemplateInput): Promise<ShiftTemplateRecord> {
    try {
      const row = await prisma.shiftTemplate.create({
        data: {
          branchId: input.branchId,
          name: input.name,
          startTime: new Date(`1970-01-01T${input.startTime}:00.000Z`),
          endTime: new Date(`1970-01-01T${input.endTime}:00.000Z`),
          ...(input.closeGraceMinutes !== undefined
            ? { closeGraceMinutes: input.closeGraceMinutes }
            : {}),
          isActive: true,
        },
      });
      return toRecord(row);
    } catch (err) {
      translateUniqueViolation(err);
    }
  }

  async update(id: number, input: UpdateShiftTemplateInput): Promise<ShiftTemplateRecord> {
    try {
      const row = await prisma.shiftTemplate.update({
        where: { id },
        data: {
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.startTime !== undefined
            ? { startTime: new Date(`1970-01-01T${input.startTime}:00.000Z`) }
            : {}),
          ...(input.endTime !== undefined
            ? { endTime: new Date(`1970-01-01T${input.endTime}:00.000Z`) }
            : {}),
          ...(input.closeGraceMinutes !== undefined
            ? { closeGraceMinutes: input.closeGraceMinutes }
            : {}),
        },
      });
      return toRecord(row);
    } catch (err) {
      translateUniqueViolation(err);
    }
  }

  async setActive(id: number, isActive: boolean): Promise<ShiftTemplateRecord> {
    const row = await prisma.shiftTemplate.update({ where: { id }, data: { isActive } });
    return toRecord(row);
  }

  async listByBranch(branchId: number, exceptId?: number): Promise<ShiftTemplateRecord[]> {
    const rows = await prisma.shiftTemplate.findMany({
      where: {
        branchId,
        ...(exceptId !== undefined ? { id: { not: exceptId } } : {}),
      },
    });
    return rows.map(toRecord);
  }

  async findActiveCovering(branchId: number, minutes: number): Promise<ShiftTemplateRecord[]> {
    const rows = await prisma.shiftTemplate.findMany({
      where: { branchId, isActive: true },
    });

    return rows
      .map(toRecord)
      .filter((record) =>
        windowContains(hhmmToMinutes(record.startTime), hhmmToMinutes(record.endTime), minutes)
      );
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const shiftTemplateRepository = new PrismaShiftTemplateRepository();
