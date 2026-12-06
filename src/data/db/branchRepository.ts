import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError, ConflictError, ValidationError } from '../../config/errors';
import { normalizeUsername } from '../../domain/shared/username';
import { BranchRepository } from '../../domain/branches/repository';
import {
  BRANCH_SORT_FIELDS,
  BranchListResult,
  BranchRecord,
  BranchStatus,
  CreateBranchInput,
  CreateBranchWithAdminInput,
  CreateBranchWithAdminResult,
  UpdateBranchInput,
} from '../../domain/branches/entity';
import { generateTemporaryPassword, hashPassword } from '../../utils/password';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';

/** The role every provisioned branch gets as its first account. */
const ADMIN_CABANG_ROLE = 'ADMIN_CABANG';

/** Safe admin projection — never selects `password` / `refresh_token`. */
const ADMIN_SELECT = {
  id: true,
  name: true,
  username: true,
  email: true,
  branchId: true,
  roleId: true,
  status: true,
} as const;

/**
 * Turn a MySQL unique-constraint failure into the 409 the API contract promises,
 * naming the field so the operator knows which value collided.
 */
function translateUniqueViolation(err: unknown, fallback: string): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    const target = (err.meta as { target?: unknown } | undefined)?.target;
    const text = Array.isArray(target) ? target.join(',') : String(target ?? '');
    if (/email/i.test(text)) {
      throw new ConflictError('A user with that email address already exists');
    }
    if (/code/i.test(text)) {
      throw new ConflictError('A branch with that code already exists');
    }
    throw new ConflictError(fallback);
  }
  throw err;
}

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

  async create(input: CreateBranchInput): Promise<BranchRecord> {
    try {
      const row = await prisma.branch.create({
        data: {
          code: input.code,
          name: input.name,
          address: input.address ?? null,
          phone: input.phone ?? null,
          // The usecase always passes false; the default is a second belt.
          isCentral: input.isCentral ?? false,
          status: 'ACTIVE',
        },
      });
      return row as BranchRecord;
    } catch (err) {
      translateUniqueViolation(err, 'A branch with those values already exists');
    }
  }

  async update(id: number, input: UpdateBranchInput): Promise<BranchRecord> {
    try {
      const row = await prisma.branch.update({
        where: { id },
        data: {
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.address !== undefined ? { address: input.address } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
        },
      });
      return row as BranchRecord;
    } catch (err) {
      translateUniqueViolation(err, 'A branch with those values already exists');
    }
  }

  async findById(id: number): Promise<BranchRecord | null> {
    const row = await prisma.branch.findUnique({ where: { id } });
    return (row as BranchRecord | null) ?? null;
  }

  async setStatus(id: number, status: BranchStatus): Promise<BranchRecord> {
    const row = await prisma.branch.update({ where: { id }, data: { status } });
    return row as BranchRecord;
  }

  async existsByCode(code: string, exceptId?: number): Promise<boolean> {
    const row = await prisma.branch.findUnique({ where: { code }, select: { id: true } });
    if (!row) return false;
    return exceptId === undefined ? true : row.id !== exceptId;
  }

  /**
   * Branch + its ADMIN_CABANG account, atomically.
   *
   * The bcrypt hash is computed BEFORE the transaction opens (bcrypt is CPU
   * work; holding a MySQL connection through it would be wasteful), and the
   * temporary password is generated here so it exists in exactly one place: the
   * return value of this method, which only the 201 response ever reads.
   *
   * Any throw inside the callback — duplicate code, duplicate email, missing
   * role — aborts the transaction, so a failed provision leaves NO branch row.
   */
  async createWithAdmin(
    input: CreateBranchWithAdminInput
  ): Promise<CreateBranchWithAdminResult> {
    const temporaryPassword = input.admin.password ? undefined : generateTemporaryPassword();
    const plainPassword = input.admin.password ?? temporaryPassword;
    if (!plainPassword) throw new AppError(500, 'A password could not be determined', 'PASSWORD_ERROR');
    const passwordHash = await hashPassword(plainPassword);

    // The admin needs a LOGIN IDENTITY, not just an address. Deriving it from
    // the email's local part means the central office keeps typing what it
    // already types; an unusable local part is a 400 here rather than a NULL
    // username that cannot sign in later.
    const username = normalizeUsername(input.admin.username ?? input.admin.email.split('@')[0]);
    if (username === null) {
      throw new ValidationError(
        'A valid admin username could not be derived from the email address. Send admin.username explicitly.'
      );
    }

    try {
      return await prisma.$transaction(async (tx) => {
        const role = await tx.role.findUnique({
          where: { name: ADMIN_CABANG_ROLE },
          select: { id: true },
        });

        if (!role) {
          // A deployment bug, not a client error: the seeder owns this role.
          throw new AppError(
            500,
            `The ${ADMIN_CABANG_ROLE} role is missing. Run "npm run db:seed" before provisioning branches.`,
            'ROLE_MISSING'
          );
        }

        const branch = await tx.branch.create({
          data: {
            code: input.branch.code,
            name: input.branch.name,
            address: input.branch.address ?? null,
            phone: input.branch.phone ?? null,
            isCentral: false,
            status: 'ACTIVE',
          },
        });

        const admin = await tx.user.create({
          data: {
            name: input.admin.name,
            username,
            email: input.admin.email,
            phone: input.admin.phone ?? null,
            password: passwordHash,
            roleId: role.id,
            branchId: branch.id,
            status: 'ACTIVE',
          },
          select: ADMIN_SELECT,
        });

        return {
          branch: branch as BranchRecord,
          admin,
          ...(temporaryPassword ? { temporaryPassword } : {}),
        };
      });
    } catch (err) {
      translateUniqueViolation(err, 'A branch or admin account with those values already exists');
    }
  }
}

export const branchRepository = new PrismaBranchRepository();
