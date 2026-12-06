import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import { generateTemporaryPassword, hashPassword } from '../../utils/password';
import { normalizeUsernameOrThrow } from '../shared/username';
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
  /**
   * OPTIONAL only because of the `employeeId` door: a client binding a new
   * login to an existing payroll row should not have to repeat the person's
   * name. Without `employeeId` the usecase still demands it (400).
   */
  name?: string;
  /**
   * The login identity. Required unless `employeeId` is given — binding a login
   * to an existing payroll row is a separate, narrower door that provisions the
   * account from the employee.
   */
  username?: string;
  /** Optional from the username migration onward. */
  email?: string | null;
  password?: string;
  phone?: string;
  roleId: number;
  branchId?: number | null;
  /**
   * Optional: bind this account to an existing payroll row.
   *
   * The employee is looked up INSIDE the caller's effective branch, so a
   * foreign-branch id answers 404 (never 403 — that would confirm the id exists
   * elsewhere). `users.employee_id` is UNIQUE, so an employee can own at most
   * one login; a second attempt is a 409.
   */
  employeeId?: number;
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
 *   4. usernames are unique (and emails, when present, are unique too);
 *   5. an optional `employeeId` must exist INSIDE the caller's effective branch
 *      (404 otherwise) and must not already own a login (409);
 *   6. with `employeeId` the payroll row is AUTHORITATIVE for name and phone —
 *      omitted values are inherited, disagreeing ones are a 400.
 */

/** A blank string is the wire's way of saying "not supplied"; the schema trims. */
function isOmitted(value: string | null | undefined): value is null | undefined {
  return value == null || value.trim() === '';
}

/**
 * Take a field the EMPLOYEE owns, refusing a value that disagrees with it.
 *
 * WHY THE EMPLOYEE WINS. `employees` is the payroll row — the person's name and
 * phone as the shop keeps them — while `users` is only a login credential.
 * `POST /api/employees { account }` already copies name and phone FROM the
 * employee; if this door took them from the request body instead, the same
 * person could end up with two different names depending on which screen
 * provisioned the login.
 *
 * WHY REFUSE INSTEAD OF SILENTLY OVERRIDING. A client that sends a name the
 * payroll row does not carry has a bug — a stale list, a wrong row picked in
 * the employee picker. Quietly preferring one side would hide that bug and
 * leave the operator looking at a form whose value never took effect, so the
 * 400 names BOTH values and the client can see which one is wrong.
 */
function inheritFromEmployee(
  field: 'name' | 'phone',
  provided: string | null | undefined,
  authoritative: string | null,
  employeeId: number
): string | null {
  if (isOmitted(provided)) return authoritative;

  if (provided.trim() !== authoritative) {
    throw new ValidationError(
      authoritative === null
        ? `employeeId ${employeeId} has no ${field} on file, but the request sent "${provided.trim()}". ` +
            `The employee record is authoritative — set the ${field} on the employee first, then bind the account.`
        : `employeeId ${employeeId} has ${field} "${authoritative}", not "${provided.trim()}". ` +
            `The employee record is authoritative — omit ${field} to inherit it, or correct the employee first.`
    );
  }

  return authoritative;
}

/**
 * Resolve the name and phone the new `users` row will carry.
 *
 * Two doors, ONE rule: with an employee the payroll row supplies both; without
 * one the request must supply the name (a missing name is a 400 here, not a
 * NOT NULL crash later).
 */
function resolveAccountIdentity(
  command: CreateUserCommand,
  linkedEmployee: { id: number; name: string; phone: string | null } | null
): { name: string; phone: string | null } {
  if (!linkedEmployee) {
    if (isOmitted(command.name)) {
      throw new ValidationError('name is required when employeeId is not supplied');
    }
    return {
      name: command.name.trim(),
      phone: isOmitted(command.phone) ? null : command.phone.trim(),
    };
  }

  const name = inheritFromEmployee('name', command.name, linkedEmployee.name, linkedEmployee.id);
  if (name === null) {
    // Unreachable — `employees.name` is NOT NULL — but it keeps the type honest
    // instead of asserting it away.
    throw new ValidationError('The linked employee has no name on file');
  }

  return {
    name,
    phone: inheritFromEmployee('phone', command.phone, linkedEmployee.phone, linkedEmployee.id),
  };
}
export class CreateUserUsecase {
  constructor(private readonly repo: UserRepository) {}

  async execute(command: CreateUserCommand, caller: CallerScope): Promise<CreateUserResult> {
    const role = await this.repo.findRoleById(command.roleId);
    if (!role) throw new ValidationError(`Unknown roleId ${command.roleId}: no such role exists.`);

    // ── Optional employee link ──────────────────────────────────────────────
    // Resolved BEFORE the branch guards, because the employee's branch is what
    // the account inherits when the client omits `branchId`. The lookup is
    // confined to the branch this request is working in — a BRANCH caller's own
    // branch, an ALL caller's X-Branch-Id, or no constraint for the consolidated
    // view — so a foreign-branch employee is indistinguishable from a missing one.
    const lookupBranchId = caller.effectiveBranchId ?? caller.branchId ?? null;
    let linkedEmployee: { id: number; branchId: number; name: string; phone: string | null } | null =
      null;

    if (command.employeeId !== undefined) {
      linkedEmployee = await this.repo.findEmployeeForLink(command.employeeId, lookupBranchId);
      if (!linkedEmployee) throw new NotFoundError('Employee');

      if (await this.repo.existsByEmployeeId(linkedEmployee.id)) {
        throw new ConflictError('That employee already has a login account');
      }
    }

    let targetBranchId = command.branchId ?? null;

    if (linkedEmployee) {
      if (command.branchId === undefined || command.branchId === null) {
        // The branch always comes from a server-side source; here, the payroll row.
        targetBranchId = linkedEmployee.branchId;
      } else if (command.branchId !== linkedEmployee.branchId) {
        // An explicit branch that disagrees with the employee's would write a
        // user whose branch and employee's branch diverge. That is a client bug,
        // not a tenancy violation, so it is a 400 and not a 403.
        throw new ValidationError(
          `employeeId ${linkedEmployee.id} belongs to branch ${linkedEmployee.branchId}, not ${command.branchId}.`
        );
      }
    }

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

    // ── Identity: the payroll row owns name and phone ───────────────────────
    // Same rule as the branch above, for the same reason: when an employee is
    // bound, the values on that row win. Omitted -> inherit; a disagreeing
    // explicit value -> 400. Without an employee, `name` must come from the
    // request (400 when missing, never a NOT NULL 500).
    //
    // Deliberately AFTER the escalation guards: a branch admin trying to mint a
    // super login must be told 403, not 400 about a name it should not have sent.
    const identity = resolveAccountIdentity(command, linkedEmployee);

    // ── Identity: username is the login, email is optional metadata ─────────
    // Both are UNIQUE in MySQL, so both are pre-checked here to answer with a
    // readable 409 instead of a raw constraint error. The pre-check is a
    // courtesy, not the guarantee — the index is what holds under concurrency,
    // and the repository maps its P2002 to the same 409.
    if (isOmitted(command.username)) {
      throw new ValidationError('username is required');
    }
    const username = normalizeUsernameOrThrow(command.username);

    if (await this.repo.existsByUsername(username)) {
      throw new ConflictError(`Username "${username}" is already taken`);
    }

    const email = isOmitted(command.email) ? null : command.email.trim().toLowerCase();
    if (email !== null && (await this.repo.existsByEmail(email))) {
      throw new ConflictError(`Email "${email}" is already registered`);
    }

    // A generated password is returned ONCE; a supplied one never comes back.
    const temporaryPassword = command.password ? undefined : generateTemporaryPassword();
    const plain = command.password ?? temporaryPassword;
    if (!plain) throw new ValidationError('A password could not be determined');

    const row: CreateUserRow = {
      name: identity.name,
      username,
      email,
      password: await hashPassword(plain),
      phone: identity.phone,
      roleId: role.id,
      branchId: targetBranchId,
      employeeId: linkedEmployee?.id ?? null,
    };

    const user = await this.repo.create(row);

    return temporaryPassword ? { user, temporaryPassword } : { user };
  }
}

/**
 * PUT /api/users/:id/password and PUT /api/employees/:id/password —
 * administrative password reset.
 *
 * The operator-facing path is the EMPTY body: the owner resets a cashier by
 * calling this with `{}`, and the new password becomes the account's USERNAME.
 * That is a deliberate choice over a random string, because the only channel
 * the operator has is their voice — "your password is your username" survives
 * being said out loud across a counter, while a 24-character random value does
 * not. It is still a credential, so it is returned exactly ONCE, in this
 * response; it is never logged and never retrievable again.
 *
 * Accounts with NO username (rows that predate the username migration) cannot
 * use that convention, so they fall back to a generated 24-character value.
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

    // Empty body -> the password IS the username, so the operator can say
    // "your password is your username" out loud. Only a legacy row without a
    // username needs a generated value.
    const temporaryPassword = command.password
      ? undefined
      : (target.username ?? generateTemporaryPassword());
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
