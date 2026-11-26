/**
 * Employee use cases — all business rules for the employee master data.
 *
 * NO PRISMA HERE. The repository is injected; tenancy is translated there.
 *
 * The rules encoded below:
 *   * `code` is unique PER BRANCH (duplicate inside a branch -> 409, same code in
 *     another branch -> fine);
 *   * a phone, when given, is normalised to canonical 08xx before it is stored;
 *   * `joinedAt`, when given, may not be in the future;
 *   * a row outside the caller's scope is a 404 (never a 403);
 *   * there is no delete — retirement is a status flip.
 */
import { ConflictError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { normalizeIndonesianPhone } from '../shared/phone';
import { requireWriteBranchId, WriteScope } from '../shared/tenant';
import {
  CreateEmployeeInput,
  EmployeeListResult,
  EmployeeRecord,
  EmployeeStatus,
  UpdateEmployeeInput,
} from './entity';
import { EmployeeRepository } from './repository';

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

/** A hire date in the future is a typo, never a plan. */
function assertJoinedAtNotFuture(joinedAt: Date | null | undefined): void {
  if (joinedAt == null) return;
  if (Number.isNaN(joinedAt.getTime())) {
    throw new ValidationError('joinedAt must be a valid date');
  }
  if (joinedAt.getTime() > Date.now()) {
    throw new ValidationError('joinedAt cannot be in the future');
  }
}

export class ListEmployeesUsecase {
  constructor(private readonly repository: EmployeeRepository) {}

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
   */
  async execute(payload: Omit<CreateEmployeeInput, 'branchId'>, scope: WriteScope): Promise<EmployeeRecord> {
    const branchId = requireWriteBranchId(scope, 'creating an employee');
    const code = normalizeCodeOrThrow(payload.code);

    assertJoinedAtNotFuture(payload.joinedAt);

    if (await this.repository.existsByCode(branchId, code)) {
      throw new ConflictError(`Employee code ${code} already exists in this branch`);
    }

    return this.repository.create({
      branchId,
      code,
      name: payload.name.trim(),
      phone: normalizePhoneOrThrow(payload.phone),
      address: payload.address ?? null,
      position: payload.position ?? null,
      joinedAt: payload.joinedAt ?? null,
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
      assertJoinedAtNotFuture(payload.joinedAt);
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
