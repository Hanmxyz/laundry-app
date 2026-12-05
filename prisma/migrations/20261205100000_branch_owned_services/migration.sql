-- 20261205100000_branch_owned_services
--
-- BRANCH-OWNED SERVICES (Phase 3C)
--
-- `services` was a strictly GLOBAL catalogue (no branch_id): the central
-- office owned every price row. A branch now may keep its OWN private
-- services (a local promo line, a branch-specific bundle) WITHOUT that
-- opening the shared catalogue:
--
--   branch_id NULL     -> the GLOBAL central-office row (exactly as before)
--   branch_id NOT NULL -> that branch's OWN private service
--
-- The column is NULLABLE on purpose: every existing row is global and stays
-- global. `branch_id` is derived from the session on the write side, never
-- from the payload — a BRANCH-scoped caller is pinned to its own branch, and
-- the routers refuse a branch touching a global or another branch's row.

ALTER TABLE services
  ADD COLUMN branch_id INT NULL AFTER sort_order,
  ADD CONSTRAINT fk_services_branch
    FOREIGN KEY (branch_id) REFERENCES branches (id)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  ADD INDEX idx_services_branch_id (branch_id);
