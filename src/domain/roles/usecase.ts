import { RoleRecord, RoleRepository } from './repository';

/**
 * GET /api/roles — the role picker.
 *
 * The projection is fixed at `{ id, name, isSuper, scopeType }`: a client needs
 * to know whether a role is a super role (so it can hide it from a branch
 * administrator) and which scope it grants, and nothing else.
 */
export class ListRolesUsecase {
  constructor(private readonly repo: RoleRepository) {}

  execute(): Promise<RoleRecord[]> {
    return this.repo.findAll();
  }
}
