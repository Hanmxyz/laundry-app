import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { NotFoundError } from '../../config/errors';
import {
  BranchStockView,
  SetStockResult,
  StockMovementListResult,
  StockMovementRecord,
} from '../../domain/branchStock/entity';
import { BranchStockRepository, SetQuantityInput } from '../../domain/branchStock/repository';
import { PaginationParams } from '../../utils/pagination';

/** Shape of a movement row with its product joined in. */
type MovementWithProduct = Prisma.StockMovementGetPayload<{
  include: { product: { select: { code: true; name: true } } };
}>;

/**
 * Map a persisted row to the API shape.
 *
 * `price` is a DECIMAL column, so it is serialised as a STRING — never as a
 * float, which would silently round money.
 */
function toMovementRecord(row: MovementWithProduct): StockMovementRecord {
  return {
    id: row.id,
    branchId: row.branchId,
    productId: row.productId,
    productCode: row.product.code,
    productName: row.product.name,
    type: row.type,
    quantity: row.quantity,
    quantityBefore: row.quantityBefore,
    quantityAfter: row.quantityAfter,
    note: row.note,
    createdById: row.createdById,
    createdAt: row.createdAt.toISOString(),
  };
}

export class PrismaBranchStockRepository implements BranchStockRepository {
  async listMatrix(branchId: number): Promise<BranchStockView[]> {
    // A LEFT JOIN in effect: every ACTIVE product is returned, and the branch's
    // counter comes along where it exists. Products never counted are NOT
    // omitted — they arrive with quantity 0 and hasCount false, so "none on the
    // shelf" and "nobody has counted this yet" stay distinguishable.
    const products = await prisma.product.findMany({
      where: { status: 'ACTIVE' },
      include: { branchStocks: { where: { branchId } } },
      orderBy: { name: 'asc' },
    });

    return products.map((product) => {
      const counter = product.branchStocks[0];
      const quantity = counter?.quantity ?? 0;

      return {
        productId: product.id,
        code: product.code,
        name: product.name,
        unit: product.unit,
        price: String(product.price),
        quantity,
        minStock: product.minStock,
        belowMinStock: quantity <= product.minStock,
        hasCount: counter !== undefined,
        updatedAt: counter ? counter.updatedAt.toISOString() : null,
      };
    });
  }

  async findView(branchId: number, productId: number): Promise<BranchStockView | null> {
    const product = await prisma.product.findUnique({
      where: { id: productId },
      include: { branchStocks: { where: { branchId } } },
    });

    if (!product) return null;

    const counter = product.branchStocks[0];
    const quantity = counter?.quantity ?? 0;

    return {
      productId: product.id,
      code: product.code,
      name: product.name,
      unit: product.unit,
      price: String(product.price),
      quantity,
      minStock: product.minStock,
      belowMinStock: quantity <= product.minStock,
      hasCount: counter !== undefined,
      updatedAt: counter ? counter.updatedAt.toISOString() : null,
    };
  }

  /**
   * Write a manual count and its ledger row in ONE transaction.
   *
   * Why a transaction and not two awaits: a crash between the counter update and
   * the movement insert would leave a number on the shelf that no history
   * explains. The whole point of a manual counter being trustworthy is that the
   * number and its reason are committed together, or not at all.
   */
  async setQuantity(input: SetQuantityInput): Promise<SetStockResult> {
    return prisma.$transaction(async (tx) => {
      const existing = await tx.branchStock.findUnique({
        where: {
          branchId_productId: { branchId: input.branchId, productId: input.productId },
        },
      });

      const quantityBefore = existing?.quantity ?? 0;
      const quantityAfter = input.quantity;

      // Re-submitting the number already on file: a legitimate success. No
      // movement row, because a zero delta would claim the shelf moved.
      if (quantityBefore === quantityAfter) {
        const unchanged = await tx.product.findUnique({
          where: { id: input.productId },
          include: { branchStocks: { where: { branchId: input.branchId } } },
        });
        if (!unchanged) throw new NotFoundError('Product');

        const counter = unchanged.branchStocks[0];
        return {
          changed: false,
          stock: {
            productId: unchanged.id,
            code: unchanged.code,
            name: unchanged.name,
            unit: unchanged.unit,
            price: String(unchanged.price),
            quantity: counter?.quantity ?? 0,
            minStock: unchanged.minStock,
            belowMinStock: (counter?.quantity ?? 0) <= unchanged.minStock,
            hasCount: counter !== undefined,
            updatedAt: counter ? counter.updatedAt.toISOString() : null,
          },
          movement: null,
        };
      }

      const delta = quantityAfter - quantityBefore;

      if (existing) {
        await tx.branchStock.update({
          where: { id: existing.id },
          data: { quantity: quantityAfter },
        });
      } else {
        await tx.branchStock.create({
          data: {
            branchId: input.branchId,
            productId: input.productId,
            quantity: quantityAfter,
          },
        });
      }

      // A first count is an OPENING balance; a later correction is an
      // ADJUSTMENT. Neither is a sale — sales arrive with the order module.
      const movement = await tx.stockMovement.create({
        data: {
          branchId: input.branchId,
          productId: input.productId,
          type: existing ? 'ADJUSTMENT' : 'OPENING',
          quantity: delta,
          quantityBefore,
          quantityAfter,
          note: input.note ?? null,
          createdById: input.createdById ?? null,
        },
        include: { product: { select: { code: true, name: true } } },
      });

      const product = await tx.product.findUnique({ where: { id: input.productId } });
      if (!product) throw new NotFoundError('Product');

      return {
        changed: true,
        stock: {
          productId: product.id,
          code: product.code,
          name: product.name,
          unit: product.unit,
          price: String(product.price),
          quantity: quantityAfter,
          minStock: product.minStock,
          belowMinStock: quantityAfter <= product.minStock,
          hasCount: true,
          updatedAt: movement.createdAt.toISOString(),
        },
        movement: toMovementRecord(movement),
      };
    });
  }

  async listMovements(
    params: PaginationParams,
    scope: Record<string, unknown>,
    productId?: number
  ): Promise<StockMovementListResult> {
    const where: Prisma.StockMovementWhereInput = {};

    // `req.baseWhere = { branchId }` mapped onto this table's own column. A
    // cross-tenant id simply matches nothing.
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;
    if (productId !== undefined) where.productId = productId;

    const [rows, total] = await Promise.all([
      prisma.stockMovement.findMany({
        where,
        include: { product: { select: { code: true, name: true } } },
        orderBy: { id: 'desc' },
        skip: params.skip,
        take: params.take,
      }),
      prisma.stockMovement.count({ where }),
    ]);

    return { items: rows.map(toMovementRecord), total };
  }

  async findActiveProduct(productId: number): Promise<{ id: number; status: string } | null> {
    const row = await prisma.product.findUnique({
      where: { id: productId },
      select: { id: true, status: true },
    });
    return row ?? null;
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const branchStockRepository = new PrismaBranchStockRepository();
