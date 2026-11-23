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

export interface BranchRepository {
  /**
   * List branches inside the resolved tenant scope.
   *
   * `scope` is `req.baseWhere`. The scope's key is `branchId` (the user-facing
   * selector); mapping it onto THIS table's key (`id`) is the data layer's job —
   * a handler must not have to know it, and must not be able to forget it.
   */
  findScoped(params: PaginationParams, scope: Record<string, unknown>): Promise<BranchListResult>;

  /** Insert one branch. Returns the created row. */
  create(input: CreateBranchInput): Promise<BranchRecord>;

  /** Update one branch. Throws NotFoundError (P2025) when the id does not exist. */
  update(id: number, input: UpdateBranchInput): Promise<BranchRecord>;

  /** Unscoped single lookup — used to decide existence before a write. */
  findById(id: number): Promise<BranchRecord | null>;

  setStatus(id: number, status: BranchStatus): Promise<BranchRecord>;

  /**
   * Unique-code probe. `exceptId` lets an update ignore the row being edited, so
   * re-saving a branch with its own code is not a conflict.
   */
  existsByCode(code: string, exceptId?: number): Promise<boolean>;

  /**
   * Provision a branch AND its ADMIN_CABANG account in ONE transaction.
   *
   * The transaction lives HERE, not in the usecase: a usecase may not import
   * PrismaClient, and the atomicity requirement ("no half-created branch") is a
   * data-layer guarantee. Any failure — duplicate branch code, duplicate admin
   * email, missing ADMIN_CABANG role — throws out of the transaction, so MySQL
   * rolls both inserts back.
   *
   * When `admin.password` is omitted the implementation generates a temporary
   * password, hashes it, and returns the plaintext ONCE in
   * `CreateBranchWithAdminResult.temporaryPassword`.
   */
  createWithAdmin(input: CreateBranchWithAdminInput): Promise<CreateBranchWithAdminResult>;
}
