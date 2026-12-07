import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import { AppError, ConflictError } from '../../config/errors';
import {
  CreateEmployeeInput,
  CreateEmployeeWithAccountInput,
  CreateEmployeeWithAccountResult,
  EmployeeAccountRole,
  EmployeeListResult,
  EmployeeRecord,
  EmployeeStatus,
  EMPLOYEE_SORT_FIELDS,
  UpdateEmployeeInput,
} from '../../domain/employees/entity';
import { EmployeeRepository } from '../../domain/employees/repository';
import { generateTemporaryPassword, hashPassword } from '../../utils/password';
import {
  buildOrderBy,
  buildWhereFilter,
  clampSortField,
  PaginationParams,
} from '../../utils/pagination';
import { mapUser, USER_LIST_SELECT } from './userRepository';
import { uniqueConstraintIndex } from './prismaUnique';

/** Statuses a `?status=` filter may legitimately name. Anything else is ignored. */
const FILTERABLE_STATUSES = new Set(['ACTIVE', 'INACTIVE', 'PENDING']);

// ────────────────────────────────────────────────────────────────────────────
// The derived account link (users.employee_id)
//
// `EmployeeRecord` carries `hasAccount` / `accountId` / `accountEmail`, but the
// `employees` table has no such columns — they are read from `users.employee_id`
// and merged here. There is NO Prisma relation between the two models on
// purpose: `laundry_db` is unmanaged, so a relation would mean a hand-written
// foreign-key migration for a value the API can compose with one extra lookup
// against an index that already exists (UNIQUE on users.employee_id).
//
// Every read path funnels through `withAccountLink`, so the three fields can
// never be present on one endpoint and missing on another — the shape of the
// contract is decided in exactly one place.
// ────────────────────────────────────────────────────────────────────────────

/** An employee row as MySQL returns it: the record WITHOUT the derived fields. */
type EmployeeRow = Omit<
  EmployeeRecord,
  'hasAccount' | 'accountId' | 'accountUsername' | 'accountEmail'
>;

/**
 * The only columns the link needs. `username` is the identity the operator
 * hands to the cashier; `email` stays because a legacy account has one and the
 * Android screen already renders it.
 */
interface AccountLink {
  id: number;
  username: string | null;
  email: string | null;
}

/**
 * Attach the link to ONE row. `account` undefined/null means "no login", which
 * is the normal case rather than an error — an employee without an account is a
 * perfectly valid payroll row.
 */
function withAccountLink(row: EmployeeRow, account: AccountLink | null | undefined): EmployeeRecord {
  return {
    ...row,
    hasAccount: account != null,
    accountId: account?.id ?? null,
    accountUsername: account?.username ?? null,
    accountEmail: account?.email ?? null,
  };
}

/**
 * Attach the link to a whole PAGE of rows in ONE extra query.
 *
 * The naive version (a `findUnique` per employee) is N+1 round-trips for a list
 * screen that exists to be scrolled, so the lookup is batched: one `IN (...)`
 * over the page's ids, then a Map merge. An empty page skips the query entirely.
 */
async function withAccountLinks(rows: EmployeeRow[]): Promise<EmployeeRecord[]> {
  if (rows.length === 0) return [];

  const links = await prisma.user.findMany({
    where: { employeeId: { in: rows.map((row) => row.id) } },
    select: { id: true, employeeId: true, username: true, email: true },
  });

  // `employeeId` is UNIQUE, so a Map cannot lose a row to a duplicate key.
  const byEmployee = new Map<number, AccountLink>();
  for (const link of links) {
    if (link.employeeId !== null) {
      byEmployee.set(link.employeeId, {
        id: link.id,
        username: link.username,
        email: link.email,
      });
    }
  }

  return rows.map((row) => withAccountLink(row, byEmployee.get(row.id)));
}

/** The single-row twin of `withAccountLinks`: one indexed lookup by employee id. */
async function withAccountLinkById(row: EmployeeRow): Promise<EmployeeRecord> {
  const account = await prisma.user.findUnique({
    where: { employeeId: row.id },
    select: { id: true, username: true, email: true },
  });
  return withAccountLink(row, account);
}

/**
 * Turn a MySQL unique-constraint failure into the 409 the API contract promises.
 *
 * A single provision can collide on FOUR different indexes — the per-branch
 * employee code, and the user's email, phone and employee_id — so the message
 * must name the one that actually fired. A wrong message sends the operator to
 * edit the wrong field.
 */
function translateUniqueViolation(err: unknown): never {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
    const index = uniqueConstraintIndex(err);

    // Order matters, and it is NOT the obvious one. BOTH indexes below contain
    // the word "employee":
    //   employees_branch_id_code_key  -> a duplicate employee CODE
    //   users_employee_id_key         -> the employee already HAS an account
    // A loose /employee/ test matches the first and would answer a duplicate
    // code with "that employee already has a login account" — a message that
    // sends the operator to fix the wrong field. Match the distinguishing
    // column instead of the table name.
    if (/employee_id/.test(index)) {
      throw new ConflictError('That employee already has a login account');
    }
    // `username` is matched BEFORE `email`: it is the identity this endpoint
    // creates, so it is the collision an operator is far more likely to hit.
    if (/username/.test(index)) {
      throw new ConflictError('That username is already taken');
    }
    if (/email/.test(index)) {
      throw new ConflictError('A user with that email address already exists');
    }
    if (/phone/.test(index)) {
      throw new ConflictError('A user with that phone number already exists');
    }
    throw new ConflictError('An employee with that code already exists in this branch');
  }
  throw err;
}

export class PrismaEmployeeRepository implements EmployeeRepository {
  async findScoped(
    params: PaginationParams,
    scope: Record<string, unknown>
  ): Promise<EmployeeListResult> {
    // `sort` comes from the query string and is interpolated into a Prisma
    // orderBy key, so it is clamped to this table's sortable columns first.
    const scoped = clampSortField(params, EMPLOYEE_SORT_FIELDS, 'name');

    // ── THE TENANT MAPPING ──────────────────────────────────────────────────
    // `req.baseWhere = { branchId: 4 }` is the session-derived selector; on this
    // table it lands on the table's OWN `branch_id` column. This is the only
    // place tenancy becomes SQL for employees — a handler never builds it.
    // ────────────────────────────────────────────────────────────────────────
    const scopeWhere: Record<string, unknown> = {};
    if (typeof scope.branchId === 'number') scopeWhere.branchId = scope.branchId;

    // ── STATUS ──────────────────────────────────────────────────────────────
    // NO status constraint by default: the branch list is the roster, and a
    // person retired by a status flip is still staff — the row was never deleted
    // (DELETE refuses once the linked login has history), so hiding it here is
    // how a branch silently loses people it still employs on paper.
    //
    // `?status=` NARROWS to exactly one value, re-validated first so a typo
    // cannot reach the enum column as a 500. There is no "hide inactive" flag:
    // a client that wants the active subset asks for ?status=ACTIVE.
    // ────────────────────────────────────────────────────────────────────────
    const requestedStatus = String(scoped.filters?.status ?? '').toUpperCase();

    const where = buildWhereFilter(scoped, scopeWhere);
    delete (where as Record<string, unknown>).status;

    if (FILTERABLE_STATUSES.has(requestedStatus)) {
      where.status = requestedStatus;
    }

    const [items, total] = await Promise.all([
      prisma.employee.findMany({
        where,
        skip: scoped.skip,
        take: scoped.take,
        orderBy: buildOrderBy(scoped),
      }),
      prisma.employee.count({ where }),
    ]);

    // The account link costs exactly ONE more query for the page (see
    // `withAccountLinks`) — never one per row.
    return { items: await withAccountLinks(items as EmployeeRow[]), total };
  }

  async findByIdScoped(id: number, scope: Record<string, unknown>): Promise<EmployeeRecord | null> {
    const where: Prisma.EmployeeWhereInput = { id };

    // Same mapping as findScoped: a cross-tenant id matches nothing -> 404.
    if (typeof scope.branchId === 'number') where.branchId = scope.branchId;

    const row = await prisma.employee.findFirst({ where });
    return row ? withAccountLinkById(row as EmployeeRow) : null;
  }

  async create(input: CreateEmployeeInput): Promise<EmployeeRecord> {
    try {
      const row = await prisma.employee.create({
        data: {
          branchId: input.branchId,
          code: input.code,
          name: input.name,
          phone: input.phone ?? null,
          address: input.address ?? null,
          position: input.position ?? null,
          joinedAt: input.joinedAt ?? null,
          status: 'ACTIVE',
        },
      });
      // A bare employee write creates NO login, so the link is null by
      // construction rather than by a follow-up lookup.
      return withAccountLink(row as EmployeeRow, null);
    } catch (err) {
      translateUniqueViolation(err);
    }
  }

  async update(id: number, input: UpdateEmployeeInput): Promise<EmployeeRecord> {
    try {
      const row = await prisma.employee.update({
        where: { id },
        data: {
          ...(input.code !== undefined ? { code: input.code } : {}),
          ...(input.name !== undefined ? { name: input.name } : {}),
          ...(input.phone !== undefined ? { phone: input.phone } : {}),
          ...(input.address !== undefined ? { address: input.address } : {}),
          ...(input.position !== undefined ? { position: input.position } : {}),
          ...(input.joinedAt !== undefined ? { joinedAt: input.joinedAt } : {}),
        },
      });
      // An edit returns the SAME shape as a read: an Android row model that
      // loses `hasAccount` after a PUT would render the wrong badge until the
      // list is reloaded.
      return withAccountLinkById(row as EmployeeRow);
    } catch (err) {
      translateUniqueViolation(err);
    }
  }

  /**
   * Retirement carries the login with it — see the interface note.
   *
   * Both rows move inside ONE transaction so there is no window in which the
   * payroll row says INACTIVE while the account still authenticates. On
   * deactivation `token_version` is incremented, which is what actually kills
   * the access tokens already on the cashier's phone: `authenticate` compares
   * the claim against the column on every request.
   */
  async setStatus(id: number, status: EmployeeStatus): Promise<EmployeeRecord> {
    const row = await prisma.$transaction(async (tx) => {
      const employee = await tx.employee.update({ where: { id }, data: { status } });

      const linked = await tx.user.findUnique({
        where: { employeeId: id },
        select: { id: true },
      });

      if (linked) {
        await tx.user.update({
          where: { id: linked.id },
          data:
            status === 'ACTIVE'
              ? { status: 'ACTIVE' }
              : { status: 'INACTIVE', tokenVersion: { increment: 1 } },
        });
      }

      return employee;
    });

    return withAccountLinkById(row as EmployeeRow);
  }

  /**
   * Delete the payroll row and its login together.
   *
   * The login goes FIRST: `users.employee_id` carries no foreign key, so the
   * order is not enforced — but if the second statement fails, an orphan LOGIN
   * is far more visible (and more dangerous) than an orphan payroll row, and the
   * caller has already proved there is no history pointing at it.
   */
  async deleteWithAccount(id: number): Promise<void> {
    await prisma.$transaction(async (tx) => {
      await tx.user.deleteMany({ where: { employeeId: id } });
      await tx.employee.delete({ where: { id } });
    });
  }

  /**
   * Count the audit rows that reference this login.
   *
   * Every FK here is `ON DELETE SET NULL`, so a delete would NOT fail — it would
   * silently erase who recorded an expense or closed a shift. That is why this
   * is a count across all eight relations rather than a "try the delete and see"
   * probe.
   */
  async countAccountHistory(accountId: number): Promise<number> {
    const [expenses, closures, coins, voidRequests, prices, servicePrices, loyalty] =
      await Promise.all([
        prisma.expense.count({ where: { recordedBy: accountId } }),
        prisma.shiftClosure.count({ where: { closedBy: accountId } }),
        prisma.coinMovement.count({ where: { actorId: accountId } }),
        prisma.voidRequest.count({
          where: { OR: [{ requestedBy: accountId }, { decidedBy: accountId }] },
        }),
        prisma.priceHistory.count({ where: { changedBy: accountId } }),
        prisma.branchServicePrice.count({ where: { updatedBy: accountId } }),
        prisma.loyaltySettings.count({ where: { updatedBy: accountId } }),
      ]);

    return expenses + closures + coins + voidRequests + prices + servicePrices + loyalty;
  }

  async existsByCode(branchId: number, code: string, exceptId?: number): Promise<boolean> {
    const found = await prisma.employee.findFirst({
      where: {
        branchId,
        code,
        ...(exceptId !== undefined ? { id: { not: exceptId } } : {}),
      },
      select: { id: true },
    });
    return found !== null;
  }

  async findAccountRoleById(roleId: number): Promise<EmployeeAccountRole | null> {
    return prisma.role.findUnique({
      where: { id: roleId },
      select: { id: true, name: true, isSuper: true, scopeType: true },
    });
  }

  async findAccountRoleByName(name: string): Promise<EmployeeAccountRole | null> {
    return prisma.role.findUnique({
      where: { name },
      select: { id: true, name: true, isSuper: true, scopeType: true },
    });
  }

  /**
   * Employee + login account, ONE transaction. Mirrors
   * `branchRepository.createWithAdmin`, and for the same reasons:
   *
   *   1. the bcrypt hash is computed BEFORE the transaction opens — bcrypt is
   *      ~100 ms of pure CPU, and holding a MySQL connection (and its locks)
   *      through it would serialise unrelated writes behind our hashing;
   *   2. the temporary password is generated HERE, so it exists in exactly one
   *      place: the return value, which only the 201 response reads. It is never
   *      stored in plaintext and never logged;
   *   3. any throw inside the callback aborts the transaction, so a duplicate
   *      username (or phone, or employee link) leaves NO employee row behind. That
   *      is the whole reason both inserts share a transaction instead of being
   *      two calls from the usecase;
   *   4. the account row copies name/phone/branch from the employee rather than
   *      from the request, so the two rows can never disagree at birth, and
   *      `employee_id` is set to the id the transaction just created.
   */
  async createWithAccount(
    input: CreateEmployeeWithAccountInput
  ): Promise<CreateEmployeeWithAccountResult> {
    const temporaryPassword = input.account.password ? undefined : generateTemporaryPassword();
    const plain = input.account.password ?? temporaryPassword;
    if (!plain) {
      throw new AppError(500, 'A password could not be determined', 'PASSWORD_MISSING');
    }

    const passwordHash = await hashPassword(plain);

    try {
      return await prisma.$transaction(async (tx) => {
        const employee = await tx.employee.create({
          data: {
            branchId: input.branchId,
            code: input.code,
            name: input.name,
            phone: input.phone ?? null,
            address: input.address ?? null,
            position: input.position ?? null,
            joinedAt: input.joinedAt ?? null,
            status: 'ACTIVE',
          },
        });

        const account = await tx.user.create({
          data: {
            name: employee.name,
            username: input.account.username,
            // Deliberately NULL: a counter-provisioned account is identified by
            // its username, and inventing an address here would be a lie that
            // later reads as a real mailbox.
            email: null,
            // `users.phone` is UNIQUE and nullable. Copying the payroll phone is
            // intentional (one person, one number) — a collision surfaces as a
            // 409 naming the phone, which is a real duplicate-person signal.
            phone: employee.phone,
            password: passwordHash,
            roleId: input.account.roleId,
            branchId: employee.branchId,
            employeeId: employee.id,
            status: 'ACTIVE',
          },
          select: USER_LIST_SELECT,
        });

        return {
          employee: withAccountLink(employee as EmployeeRow, {
            id: account.id,
            username: account.username,
            email: account.email,
          }),
          account: mapUser(account),
          ...(temporaryPassword ? { temporaryPassword } : {}),
        };
      });
    } catch (err) {
      translateUniqueViolation(err);
    }
  }
}


/** Singleton the HTTP layer imports — one instance per process. */
export const employeeRepository = new PrismaEmployeeRepository();
