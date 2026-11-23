import { ConflictError, NotFoundError } from '../../config/errors';
import { PaginationParams } from '../../utils/pagination';
import {
  BranchListResult,
  BranchRecord,
  BranchStatus,
  CreateBranchInput,
  CreateBranchWithAdminInput,
  CreateBranchWithAdminResult,
  UpdateBranchInput,
} from './entity';
import { BranchRepository } from './repository';
import { UserRepository } from '../users/repository';

/**
 * Read-only listing for GET /api/branches — the central office's "profile list"
 * and a branch user's single own-branch row.
 *
 * The scope is passed straight through to the repository and applied at the
 * base of the query, so a handler cannot accidentally issue an unscoped list.
 */
export class ListBranchesUsecase {
  constructor(private readonly repo: BranchRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<BranchListResult> {
    return this.repo.findScoped(params, scope);
  }
}

/** Branch codes are stored upper-case so "br-paiton" and "BR-PAITON" collide. */
export function normalizeBranchCode(code: string): string {
  return code.trim().toUpperCase();
}

/**
 * Create a branch on its own (no admin account).
 *
 * `isCentral` is stripped: the central-office row is a SINGLETON that
 * `src/seed.ts` owns. Letting the API mint a second `is_central = true` row would
 * break every "the central office" assumption downstream (X-Branch-Id switching,
 * central-only reports) and is not something a form should be able to do.
 */
export class CreateBranchUsecase {
  constructor(private readonly repo: BranchRepository) {}

  async execute(input: CreateBranchInput): Promise<BranchRecord> {
    const code = normalizeBranchCode(input.code);

    if (await this.repo.existsByCode(code)) {
      throw new ConflictError(`Branch code "${code}" is already in use`);
    }

    return this.repo.create({
      code,
      name: input.name,
      address: input.address ?? null,
      phone: input.phone ?? null,
      isCentral: false,
    });
  }
}

/**
 * Update branch profile data.
 *
 * `isCentral` is NOT part of `UpdateBranchInput` and is stripped here as well, so
 * a client that smuggles the key into the JSON body cannot promote a branch to
 * the central office. Only the seeder sets that flag.
 */
export class UpdateBranchUsecase {
  constructor(private readonly repo: BranchRepository) {}

  async execute(id: number, input: UpdateBranchInput): Promise<BranchRecord> {
    const existing = await this.repo.findById(id);
    if (!existing) throw new NotFoundError('Branch');

    // Defensive strip — the zod schema already drops unknown keys, and the
    // repository input type does not carry it either.
    const { isCentral: _ignoredIsCentral, ...fields } = input as UpdateBranchInput & {
      isCentral?: boolean;
    };

    const next: UpdateBranchInput = { ...fields };

    if (next.code !== undefined) {
      const code = normalizeBranchCode(next.code);
      if (await this.repo.existsByCode(code, id)) {
        throw new ConflictError(`Branch code "${code}" is already in use`);
      }
      next.code = code;
    }

    return this.repo.update(id, next);
  }
}

/**
 * Activate / deactivate a branch.
 *
 * A branch with ACTIVE users cannot be closed: those accounts would keep a
 * session pointing at a closed tenant. The count is reported so the operator
 * knows what to move first.
 */
export class SetBranchStatusUsecase {
  constructor(
    private readonly repo: BranchRepository,
    private readonly userRepo: UserRepository
  ) {}

  async execute(id: number, status: BranchStatus): Promise<BranchRecord> {
    const branch = await this.repo.findById(id);
    if (!branch) throw new NotFoundError('Branch');

    if (status === 'INACTIVE') {
      const activeUsers = await this.userRepo.countActiveByBranch(id);
      if (activeUsers > 0) {
        throw new ConflictError(
          `Branch "${branch.code}" still has ${activeUsers} active user(s). ` +
            'Deactivate or move those accounts before closing the branch.'
        );
      }
    }

    return this.repo.setStatus(id, status);
  }
}

/**
 * Provision a branch AND its first ADMIN_CABANG account.
 *
 * The ADMIN_CABANG role is looked up BY NAME inside the transaction, and the
 * whole thing is one repository call so the usecase never touches Prisma. The
 * temporary password (when the caller did not supply one) is returned exactly
 * once, from this response, and is never logged.
 */
export class CreateBranchWithAdminUsecase {
  constructor(private readonly repo: BranchRepository) {}

  async execute(input: CreateBranchWithAdminInput): Promise<CreateBranchWithAdminResult> {
    const code = normalizeBranchCode(input.branch.code);

    // Friendly pre-check. The transaction still enforces uniqueness, so a race
    // between two concurrent provisions ends in a 409, not a half-created row.
    if (await this.repo.existsByCode(code)) {
      throw new ConflictError(`Branch code "${code}" is already in use`);
    }

    return this.repo.createWithAdmin({
      branch: {
        code,
        name: input.branch.name,
        address: input.branch.address ?? null,
        phone: input.branch.phone ?? null,
        // See CreateBranchUsecase: the central office is a seeded singleton.
        isCentral: false,
      },
      admin: {
        name: input.admin.name,
        email: input.admin.email.trim().toLowerCase(),
        phone: input.admin.phone ?? null,
        password: input.admin.password,
      },
    });
  }
}
