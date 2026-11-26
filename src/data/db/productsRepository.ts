import { prisma } from '../../config/database';
import { ProductRepository } from '../../domain/products/repository';
import {
  CreateProductInput,
  PRODUCT_SORT_FIELDS,
  ProductListResult,
  ProductRecord,
  ProductStatus,
  UpdateProductInput,
} from '../../domain/products/entity';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

/** The shape Prisma returns for a `products` row (decimals are Decimal objects). */
interface ProductRow {
  id: number;
  code: string;
  name: string;
  unit: string;
  price: { toString(): string };
  cost: { toString(): string } | null;
  stock: number;
  minStock: number;
  status: string;
  createdAt: Date;
  updatedAt: Date;
}

/** DECIMAL(14,2) values are serialized as STRINGS — never floats. */
function toRecord(row: ProductRow): ProductRecord {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    unit: row.unit,
    price: row.price.toString(),
    cost: row.cost === null ? null : row.cost.toString(),
    stock: row.stock,
    minStock: row.minStock,
    status: row.status,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class PrismaProductRepository implements ProductRepository {
  async findMany(params: PaginationParams): Promise<ProductListResult> {
    const scoped = clampSortField(params, PRODUCT_SORT_FIELDS, 'id');

    // INACTIVE rows are hidden by the base where; `?status=INACTIVE` is
    // whitelisted and merges on top of it.
    const where = buildWhereFilter(scoped, { status: { not: 'INACTIVE' } });

    const [items, total] = await Promise.all([
      prisma.product.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.product.count({ where }),
    ]);

    return { items: items.map((row) => toRecord(row as ProductRow)), total };
  }

  async findById(id: number): Promise<ProductRecord | null> {
    const row = await prisma.product.findUnique({ where: { id } });
    return row ? toRecord(row as ProductRow) : null;
  }

  /**
   * NOTE what is NOT in this payload: `stock`. A new product starts at the
   * column default (0); the counter only moves through the stock ledger.
   */
  async create(input: CreateProductInput): Promise<ProductRecord> {
    const row = await prisma.product.create({
      data: {
        code: input.code,
        name: input.name,
        unit: input.unit,
        price: input.price.toFixed(2),
        cost: input.cost === undefined || input.cost === null ? null : input.cost.toFixed(2),
        minStock: input.minStock ?? 0,
        status: 'ACTIVE',
      },
    });
    return toRecord(row as ProductRow);
  }

  /** Also `stock`-free: an update can never move the central counter. */
  async update(id: number, input: UpdateProductInput): Promise<ProductRecord> {
    const row = await prisma.product.update({
      where: { id },
      data: {
        ...(input.code !== undefined ? { code: input.code } : {}),
        ...(input.name !== undefined ? { name: input.name } : {}),
        ...(input.unit !== undefined ? { unit: input.unit } : {}),
        ...(input.price !== undefined ? { price: input.price.toFixed(2) } : {}),
        ...(input.cost !== undefined
          ? { cost: input.cost === null ? null : input.cost.toFixed(2) }
          : {}),
        ...(input.minStock !== undefined ? { minStock: input.minStock } : {}),
      },
    });
    return toRecord(row as ProductRow);
  }

  async setStatus(id: number, status: ProductStatus): Promise<ProductRecord> {
    const row = await prisma.product.update({ where: { id }, data: { status } });
    return toRecord(row as ProductRow);
  }

  async existsByCode(code: string, exceptId?: number): Promise<boolean> {
    const row = await prisma.product.findUnique({ where: { code }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }
}

export const productsRepository = new PrismaProductRepository();
