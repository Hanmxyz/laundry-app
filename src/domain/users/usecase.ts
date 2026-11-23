import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { generateTemporaryPassword, hashPassword } from '../../utils/password';
import {
  CallerScope,
  CreateUserInput as CreateUserRow,
  CreateUserResult,
  UserListResult,
  UserRecord,
} from './entity';
import { UserRepository } from './repository';

/** Fields a client supplies to POST /api/users (password is still plaintext). */
export interface CreateUserCommand {
  name: string;
  email: string;
  password?: string;
  phone?: string;
  roleId: number;
  branchId?: number | null;
}

export interface ResetPasswordCommand {
  password?: string;
}

export interface ResetPasswordResult {
  /** Present ONLY when the server generated the password for this response. */
  temporaryPassword?: string;
}

/**
 * Read-only listing for GET /api/users — the tenant-isolation canary.
 *
 * An ALL-scoped user (no header) sees every branch's users; an ALL-scoped user
 * with `X-Branch-Id` sees exactly that branch; a BRANCH-scoped user sees only
 * its own branch no matter what the client sends.
 */
export class ListUsersUsecase {
  constructor(private readonly repo: UserRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<UserListResult> {
    return this.repo.findScoped(params, scope);
  }
}

/**
 * Shared guard for every user write: a BRANCH-scoped caller may only act on a
 * user in its OWN branch.
 *
 * The scope comes from the session (`CallerScope`), never from the payload, so a
 * branch admin cannot reach across tenants by editing the request body.
 */
function assertCallerMayActOn(target: UserRecord, caller: CallerScope): void {
  if (caller.scopeType === 'ALL') return;

  if (caller.branchId == null || target.branchId !== caller.branchId) {
    throw new ForbiddenError('A branch administrator can only manage users in its own branch.');
  }
}

/**
 * GET /api/users/:id — single user inside the caller's scope.
 *
 * A row OUTSIDE the scope is reported as 404, never 403: a 403 would confirm
 * that the id exists in another tenant, which is exactly the leak the scoping
 * exists to prevent.
 */
export class GetUserUsecase {
  constructor(private readonly repo: UserRepository) {}

  async execute(id: number, caller: CallerScope): Promise<UserRecord> {
    const user = await this.repo.findById(id);
    if (!user) throw new NotFoundError('User');

    if (caller.scopeType === 'BRANCH' && user.branchId !== caller.branchId) {
      throw new NotFoundError('User');
    }

    return user;
  }
}

/**
 * POST /api/users — provision a staff account.
 *
 * Rules enforced HERE (not only in the router), because a second entry point
 * (bulk import, a future mobile screen) must inherit them automatically:
 *
 *   1. only a scope_type = ALL caller may create a central-office account
 *      (`branchId: null`);
 *   2. a BRANCH-scoped caller may only create inside its own branch;
 *   3. a BRANCH-scoped caller may never grant a super role (`is_super`), which
 *      would let a branch admin escalate itself to the central office;
 *   4. emails are unique.
 */
export class CreateUserUsecase {
  constructor(private readonly repo: UserRepository) {}

  async execute(command: CreateUserCommand, caller: CallerScope): Promise<CreateUserResult> {
    const role = await this.repo.findRoleById(command.roleId);
    if (!role) throw new ValidationError(`Unknown roleId ${command.roleId}: no such role exists.`);

    const targetBranchId = command.branchId ?? null;

    if (caller.scopeType === 'BRANCH') {
      // Privilege escalation guard: a super role ignores every grant table, so a
      // branch admin granting it would own the whole installation.
      if (role.isSuper) {
        throw new ForbiddenError(
          `A branch administrator cannot grant the super administrator role "${role.name}".`
        );
      }

      if (targetBranchId === null) {
        throw new ForbiddenError(
          'A branch administrator cannot create a central-office account (branchId: null).'
        );
      }

      if (targetBranchId !== caller.branchId) {
        throw new ForbiddenError('A branch administrator can only create users in its own branch.');
      }
    }

    const email = command.email.trim().toLowerCase();
    if (await this.repo.existsByEmail(email)) {
      throw new ConflictError(`Email "${email}" is already registered`);
    }

    // A generated password is returned ONCE; a supplied one never comes back.
    const temporaryPassword = command.password ? undefined : generateTemporaryPassword();
    const plain = command.password ?? temporaryPassword;
    if (!plain) throw new ValidationError('A password could not be determined');

    const row: CreateUserRow = {
      name: command.name,
      email,
      password: await hashPassword(plain),
      phone: command.phone ?? null,
      roleId: role.id,
      branchId: targetBranchId,
    };

    const user = await this.repo.create(row);

    return temporaryPassword ? { user, temporaryPassword } : { user };
  }
}

/**
 * PUT /api/users/:id/password — administrative password reset.
 *
 * Bumps `token_version` in the same operation, so every access token that user
 * already holds dies immediately. That is the whole point of an admin reset: a
 * compromised session must not survive it.
 */
export class ResetPasswordUsecase {
  constructor(private readonly repo: UserRepository) {}

  async execute(
    targetId: number,
    command: ResetPasswordCommand,
    caller: CallerScope
  ): Promise<ResetPasswordResult> {
    const target = await this.repo.findById(targetId);
    if (!target) throw new NotFoundError('User');

    assertCallerMayActOn(target, caller);

    const temporaryPassword = command.password ? undefined : generateTemporaryPassword();
    const plain = command.password ?? temporaryPassword;
    if (!plain) throw new ValidationError('A password could not be determined');

    await this.repo.updatePassword(targetId, await hashPassword(plain));
    await this.repo.incrementTokenVersion(targetId);

    return temporaryPassword ? { temporaryPassword } : {};
  }
}

/**
 * PATCH /api/users/:id/status — activate / deactivate an account.
 *
 * Deactivation bumps `token_version` so the account is kicked out of every
 * device at once. An administrator may not deactivate ITSELF: that would lock
 * the operator out of the screen it is standing on.
 */
export class SetUserStatusUsecase {
  constructor(private readonly repo: UserRepository) {}

  async execute(
    targetId: number,
    status: 'ACTIVE' | 'INACTIVE',
    caller: CallerScope
  ): Promise<UserRecord> {
    const target = await this.repo.findById(targetId);
    if (!target) throw new NotFoundError('User');

    assertCallerMayActOn(target, caller);

    if (status === 'INACTIVE') {
      if (target.id === caller.userId) {
        throw new ValidationError('You cannot deactivate your own account.');
      }
      const user = await this.repo.setStatus(targetId, 'INACTIVE');
      await this.repo.incrementTokenVersion(targetId);
      return user;
    }

    return this.repo.setStatus(targetId, 'ACTIVE');
  }
}
