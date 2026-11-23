/**
 * Roles — READ-ONLY in Phase 2A.
 *
 * The client needs this list to populate the role picker on the user form. The
 * RBAC write side (creating roles, editing the grant matrix) is a later phase
 * and is deliberately absent here.
 */

/** What the role picker needs — no grant rows, no timestamps. */
export interface RoleRecord {
  id: number;
  name: string;
  isSuper: boolean;
  scopeType: string;
}

export interface RoleRepository {
  findAll(): Promise<RoleRecord[]>;
}
