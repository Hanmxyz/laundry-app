import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import {
  COIN_MOVEMENT_TYPES,
  CoinMovementListResult,
  CoinMovementRecord,
  CoinMovementType,
  CoinBalanceView,
} from '../../domain/coinMovements/entity';
import {
  CoinMovementFilters,
  CoinMovementRepository,
  CreateCoinMovementInput,
} from '../../domain/coinMovements/repository';
import { PaginationParams } from '../../utils/pagination';

type CoinMovementRow = Prisma.CoinMovementGetPayload<object>;

function toRecord(row: CoinMovementRow): CoinMovementRecord {
  return {
    id: row.id,
    branchId: row.branchId,
    type: row.type as CoinMovementType,
    quantity: row.quantity,
    orderId: row.orderId,
    actorId: row.actorId,
    note: row.note,
    createdAt: row.createdAt.toISOString(),
  };
}

export class PrismaCoinMovementRepository implements CoinMovementRepository {
  async list(
    params: PaginationParams,
    scope: Record<string, unknown>,
    filters: CoinMovementFilters
  ): Promise<CoinMovementListResult> {
    const where: Prisma.CoinMovementWhereInput = {};

    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const type = String(filters.type ?? '').toUpperCase();
    if ((COIN_MOVEMENT_TYPES as readonly string[]).includes(type)) {
      where.type = type as CoinMovementType;
    }

    const from = filters.from;
    const to = filters.to;
    if (typeof from === 'string' || typeof to === 'string') {
      const range: Prisma.DateTimeFilter = {};
      if (typeof from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(from)) {
        range.gte = new Date(`${from}T00:00:00.000Z`);
      }
      if (typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to)) {
        // Inclusive end date: the whole day, not midnight of it.
        range.lt = new Date(`${to}T00:00:00.000Z`);
        range.lt.setUTCDate(range.lt.getUTCDate() + 1);
      }
      where.createdAt = range;
    }

    const [rows, total] = await Promise.all([
      prisma.coinMovement.findMany({
        where,
        orderBy: { id: 'desc' },
        skip: params.skip,
        take: params.take,
      }),
      prisma.coinMovement.count({ where }),
    ]);

    return { items: rows.map(toRecord), total };
  }

  async create(input: CreateCoinMovementInput): Promise<CoinMovementRecord> {
    const row = await prisma.coinMovement.create({
      data: {
        branchId: input.branchId,
        type: input.type,
        quantity: input.quantity,
        note: input.note ?? null,
        actorId: input.actorId,
      },
    });
    return toRecord(row);
  }

  async balance(branchId: number | null): Promise<CoinBalanceView> {
    // null = consolidated: no branch filter, the signed sum over every
    // branch's drawer (the response reports branchId: null).
    const result = await prisma.coinMovement.aggregate({
      where: branchId == null ? {} : { branchId },
      _sum: { quantity: true },
    });
    return { branchId, balance: result._sum.quantity ?? 0 };
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const coinMovementRepository = new PrismaCoinMovementRepository();
