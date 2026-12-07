/**
 * Employee use cases — all business rules for the employee master data.
 *
 * NO PRISMA HERE. The repository is injected; tenancy is translated there.
 *
 * The rules encoded below:
 *   * `code` is unique PER BRANCH (duplicate inside a branch -> 409, same code in
 *     another branch -> fine);
 *   * a phone, when given, is normalised to canonical 08xx before it is stored;
 *   * `joinedAt`, when given, must fall within [2000-01-01, today + 180 days]:
 *     a hire date is a PLAN, not a record, but an implausible one (a mistyped
 *     year, either direction) corrupts every tenure report built on it;
 *   * a row outside the caller's scope is a 404 (never a 403);
 *   * DELETE is allowed only while the linked login has NO history; otherwise the
 *     person is retired with a status flip, because a delete would null out the
 *     audit rows that name them;
 *   * an OPTIONAL `account` block provisions a login in the same transaction,
 *     and a BRANCH-scoped caller may never attach a super role to it.
 */
import { AppError, ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { normalizeIndonesianPhone } from '../shared/phone';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import { normalizeUsernameOrThrow } from '../shared/username';
import { CallerScope } from '../users/entity';
import {
  ResetPasswordCommand,
  ResetPasswordResult,
  ResetPasswordUsecase,
} from '../users/usecase';
import {
  CreateEmployeeInput,
  CreateEmployeeWithAccountResult,
  EmployeeAccountInput,
  EmployeeListResult,
  EmployeeRecord,
  EmployeeStatus,
  UpdateEmployeeInput,
} from './entity';
import { EmployeeRepository } from './repository';
import { joinedAtMaxTime, joinedAtMinTime, startOfUtcDay } from './joinedAt';

/**
 * The role an employee login gets when the caller does not name one.
 *
 * The seeder owns role names, so this is a NAME, not an id: the id differs per
 * installation and hardcoding one would attach a login to whatever role happens
 * to sit at that id.
 */
const DEFAULT_ACCOUNT_ROLE = 'KASIR';

/**
 * The 201 payload of POST /api/employees.
 *
 * Without an `account` block this is the bare employee row — byte-identical to
 * the pre-account contract the Android client already consumes. With one it is
 * the combined `{ employee, account, temporaryPassword? }` object. The handler
 * discriminates with `'account' in result`, which is exactly the field that only
 * the combined shape carries.
 */
export type CreateEmployeeResult = EmployeeRecord | CreateEmployeeWithAccountResult;


/** Shared by create and update: normalise, or refuse with a 400. */
function normalizePhoneOrThrow(phone: string | null | undefined): string | null {
  if (phone == null) return null;
  if (phone.trim() === '') return null;

  const normalized = normalizeIndonesianPhone(phone);
  if (normalized === null) {
    throw new ValidationError(
      'Phone must be a plausible Indonesian number: 08xx, 628xx or +628xx, 9-15 digits after normalisation'
    );
  }
  return normalized;
}

/** Codes are stored upper-case so `emp-001` and `EMP-001` are one code. */
function normalizeCodeOrThrow(code: string): string {
  const normalized = code.trim().toUpperCase();
  if (normalized === '') throw new ValidationError('Employee code is required');
  return normalized;
}

/**
 * A hire date is a PLAN, not a record: onboarding someone up to 180 days before
 * their first shift is normal. The window is shared with the Zod layer
 * (`./joinedAt`), and the messages are byte-identical to it so a caller that
 * reaches the domain layer directly sees the same string.
 */
function assertJoinedAtWindow(joinedAt: Date | null | undefined): void {
  if (joinedAt == null) return;
  if (Number.isNaN(joinedAt.getTime())) {
    throw new ValidationError('joinedAt must be a valid date');
  }
  if (startOfUtcDay(joinedAt) > joinedAtMaxTime()) {
    throw new ValidationError('joinedAt cannot be more than 180 days in the future');
  }
  if (startOfUtcDay(joinedAt) < joinedAtMinTime()) {
    throw new ValidationError('joinedAt cannot be before 2000-01-01');
  }
}

export class ListEmployeesUsecase {
  constructor(private readonly repository: EmployeeRepository) {}

  /**
   * Every status comes back; `?status=` narrows it. A retired employee is a
   * status flip, not a delete, so the branch roster has to keep showing them.
   */
  async execute(params: PaginationParams, scope: Record<string, unknown>): Promise<EmployeeListResult> {
    return this.repository.findScoped(params, scope);
  }
}

export class GetEmployeeUsecase {
  constructor(private readonly repository: EmployeeRepository) {}

  async execute(id: number, scope: Record<string, unknown>): Promise<EmployeeRecord> {
    const row = await this.repository.findByIdScoped(id, scope);
    if (!row) throw new NotFoundError('Employee');
    return row;
  }
}

export class CreateEmployeeUsecase {
  constructor(private readonly repository: EmployeeRepository) {}

  /**
   * @param scope the SESSION-derived write scope. A payload `branchId` never
   *              reaches this method — the zod schema refuses it first.
   *
   * With `payload.account` absent this is the legacy employee-only write. With
   * it present the SAME normalisation runs for the employee half, the account's
   * role is resolved and guarded HERE (a branch admin must not mint a super
   * login), and the two rows are then written in one transaction by the
   * repository. The duplicate-email check is deliberately NOT done here: only
   * the UNIQUE index on `users.email` is race-free, and the repository maps its
   * P2002 to a 409 — which also proves the employee row was rolled back.
   */
  async execute(
    payload: Omit<CreateEmployeeInput, 'branchId'> & { account?: EmployeeAccountInput },
    scope: WriteScope
  ): Promise<CreateEmployeeResult> {
    const branchId = requireWriteBranchId(scope, 'creating an employee');
    const code = normalizeCodeOrThrow(payload.code);

    assertJoinedAtWindow(payload.joinedAt);

    if (await this.repository.existsByCode(branchId, code)) {
      throw new ConflictError(`Employee code ${code} already exists in this branch`);
    }

    const employee: CreateEmployeeInput = {
      branchId,
      code,
      name: payload.name.trim(),
      phone: normalizePhoneOrThrow(payload.phone),
      address: payload.address ?? null,
      position: payload.position ?? null,
      joinedAt: payload.joinedAt ?? null,
    };

    // ── The legacy path: employee only, no login ────────────────────────────
    if (!payload.account) {
      return this.repository.create(employee);
    }

    // ── The opt-in path: employee + login, one transaction ───────────────────
    const role =
      payload.account.roleId !== undefined
        ? await this.repository.findAccountRoleById(payload.account.roleId)
        : await this.repository.findAccountRoleByName(DEFAULT_ACCOUNT_ROLE);

    if (!role) {
      if (payload.account.roleId !== undefined) {
        throw new ValidationError(
          `Unknown roleId ${payload.account.roleId}: no such role exists.`
        );
      }
      // A missing SEEDED role is a deployment bug, not a client error: the
      // seeder owns role names, so the operator is told what to run.
      throw new AppError(
        500,
        `The ${DEFAULT_ACCOUNT_ROLE} role is missing. Run "npm run db:seed" before provisioning employee accounts.`,
        'ROLE_MISSING'
      );
    }

    // Same escalation guard as CreateUserUsecase, enforced in the DOMAIN layer
    // so a second entry point cannot bypass it: a super role ignores every grant
    // table, so a branch admin granting one would own the installation.
    if (scope.scopeType === 'BRANCH' && role.isSuper) {
      throw new ForbiddenError(
        `A branch administrator cannot grant the super administrator role "${role.name}".`
      );
    }

    return this.repository.createWithAccount({
      ...employee,
      account: {
        username: normalizeUsernameOrThrow(payload.account.username),
        password: payload.account.password,
        roleId: role.id,
      },
    });
  }
}

export class UpdateEmployeeUsecase {
  constructor(private readonly repository: EmployeeRepository) {}

  async execute(id: number, payload: UpdateEmployeeInput, scope: WriteScope): Promise<EmployeeRecord> {
    const branchId = requireWriteBranchId(scope, 'updating an employee');

    // Scoped lookup first: a row from another branch is a 404 and is never touched.
    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Employee');

    const data: UpdateEmployeeInput = {};

    if (payload.code !== undefined) {
      const code = normalizeCodeOrThrow(payload.code);
      if (code !== existing.code && (await this.repository.existsByCode(existing.branchId, code, id))) {
        throw new ConflictError(`Employee code ${code} already exists in this branch`);
      }
      data.code = code;
    }
    if (payload.name !== undefined) data.name = payload.name.trim();
    if (payload.phone !== undefined) data.phone = normalizePhoneOrThrow(payload.phone);
    if (payload.address !== undefined) data.address = payload.address;
    if (payload.position !== undefined) data.position = payload.position;
    if (payload.joinedAt !== undefined) {
      assertJoinedAtWindow(payload.joinedAt);
      data.joinedAt = payload.joinedAt;
    }

    if (Object.keys(data).length === 0) {
      throw new ValidationError('At least one field must be supplied');
    }

    return this.repository.update(id, data);
  }
}

export class SetEmployeeStatusUsecase {
  constructor(private readonly repository: EmployeeRepository) {}

  async execute(id: number, status: EmployeeStatus, scope: WriteScope): Promise<EmployeeRecord> {
    const branchId = requireWriteBranchId(scope, 'changing an employee status');

    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Employee');

    return this.repository.setStatus(id, status);
  }
}

/**
 * DELETE /api/employees/:id — remove a person who never worked here.
 *
 * The distinction this class exists to enforce: an employee with HISTORY is
 * never deleted, because every audit row that names their login is
 * `ON DELETE SET NULL` — the delete would succeed and quietly erase who took
 * the money. Such a person is retired with `PATCH .../status` instead, and the
 * 409 message says so.
 *
 * Order matters: the scoped lookup answers "does this row exist for me" (404 for
 * another branch, never 403), then the history probe answers "may it be
 * deleted" (409).
 */
export class DeleteEmployeeUsecase {
  constructor(private readonly repository: EmployeeRepository) {}

  async execute(id: number, scope: WriteScope): Promise<void> {
    const branchId = requireWriteBranchId(scope, 'deleting an employee');

    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Employee');

    if (existing.accountId !== null) {
      const history = await this.repository.countAccountHistory(existing.accountId);
      if (history > 0) {
        throw new ConflictError(
          'This employee has transaction history (shifts, expenses or coin movements) and cannot be deleted. ' +
            'Set the status to INACTIVE instead — the record stays auditable.'
        );
      }
    }

    await this.repository.deleteWithAccount(id);
  }
}

/**
 * PUT /api/employees/:id/password — administrative reset for the linked login.
 *
 * Deliberately expressed in EMPLOYEE ids: the owner's screen knows the payroll
 * row, not `users.id`, and making them discover the account id first is the kind
 * of step that ends with a reset applied to the wrong person. The actual work is
 * delegated to `ResetPasswordUsecase`, so the branch guard, the super guard and
 * the token-version bump cannot drift between the two entry points.
 */
export class ResetEmployeePasswordUsecase {
  constructor(
    private readonly repository: EmployeeRepository,
    private readonly resetPassword: ResetPasswordUsecase
  ) {}

  async execute(
    id: number,
    command: ResetPasswordCommand,
    scope: WriteScope,
    caller: CallerScope
  ): Promise<ResetPasswordResult> {
    const branchId = requireWriteBranchId(scope, 'resetting an employee password');

    const existing = await this.repository.findByIdScoped(id, { branchId });
    if (!existing) throw new NotFoundError('Employee');

    if (existing.accountId === null) {
      throw new NotFoundError('Employee login account');
    }

    return this.resetPassword.execute(existing.accountId, command, caller);
  }
}
