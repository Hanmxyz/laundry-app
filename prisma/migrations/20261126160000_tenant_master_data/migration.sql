-- Migration: 20261126160000_tenant_master_data
-- Phase 3B — the first TENANT-SCOPED master data: customers and employees.
--
-- ─────────────────────────────────────────────────────────────────────────────
-- THE UNMANAGED-MIGRATION CONTRACT (read before editing)
-- ─────────────────────────────────────────────────────────────────────────────
-- `laundry_db` is UNMANAGED. These statements were NOT produced by
-- `prisma migrate dev` — that command, `prisma migrate reset` and
-- `prisma db push` are FORBIDDEN here, because an unmanaged database has no
-- migration history for Prisma to diff against and any of those three would
-- demand (or silently perform) a destructive reset.
--
-- The workflow is therefore:
--   1. write the DDL by hand in prisma/migrations/<timestamp>_<name>/migration.sql
--      (this file),
--   2. apply it with a GUARDED script that refuses to run when the target state
--      is already present — scripts/migrations/apply-20261126160000-tenant-master-data.sh,
--   3. record it as applied so Prisma's history matches reality:
--        npx prisma migrate resolve --applied 20261126160000_tenant_master_data
--
-- `npx prisma generate` is always allowed and is required after this migration.
--
-- The table and column names below are the CONTRACT with prisma/schema.prisma:
-- each Prisma model carries `@@map("…")` and each field carries `@map("…")`, so
-- the DDL must use exactly the snake_case names declared there. Changing a name
-- in one place without the other breaks the Prisma client at runtime, not at
-- build time — so this file and schema.prisma are edited together or not at all.
--
-- Scope of this migration: TWO tables only, and both are TENANT-SCOPED.
-- Unlike the Phase 3A catalogue (units, categories, services, products — global,
-- pusat-owned), a customer and an employee BELONG to one branch:
--   * `branch_id` is NOT NULL — a row with no branch would be invisible to every
--     scoped query, which is the worst possible failure mode (the branch that
--     created it could never see it again);
--   * the FK points at `branches(id)` with ON DELETE RESTRICT — deleting a
--     branch must never silently erase its customers and staff. An operator who
--     really wants to remove a branch has to move or retire the data first;
--   * `code` is unique PER BRANCH, never globally: Istiqomah and Paiton may each
--     run their own CUST-001, and a global unique would leak one branch's
--     numbering into the other branch's namespace.
-- Both tables are therefore NOT in the tenant-scope audit allow-list; the audit
-- must report them as PASS.
-- ─────────────────────────────────────────────────────────────────────────────

-- CreateTable: customers (a laundry shop's customers, owned by ONE branch)
CREATE TABLE `customers` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `branch_id` INTEGER NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(191) NULL,
    `address` TEXT NULL,
    `notes` TEXT NULL,
    `status` ENUM('ACTIVE', 'INACTIVE', 'PENDING') NOT NULL DEFAULT 'ACTIVE',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    -- Per-branch numbering. The composite unique also serves the
    -- "one branch's rows" lookup, but an explicit single-column index is kept
    -- so a scoped query never depends on a composite's prefix rule.
    UNIQUE INDEX `customers_branch_id_code_key`(`branch_id`, `code`),
    INDEX `customers_branch_id_idx`(`branch_id`),
    INDEX `customers_branch_id_name_idx`(`branch_id`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ENGINE=InnoDB;

-- CreateTable: employees (branch staff RECORDS — NOT login credentials;
-- `users` holds the logins and links back through users.employee_id)
CREATE TABLE `employees` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `branch_id` INTEGER NOT NULL,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(191) NULL,
    `address` TEXT NULL,
    `position` VARCHAR(191) NULL,
    `joined_at` DATE NULL,
    `status` ENUM('ACTIVE', 'INACTIVE', 'PENDING') NOT NULL DEFAULT 'ACTIVE',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `employees_branch_id_code_key`(`branch_id`, `code`),
    INDEX `employees_branch_id_idx`(`branch_id`),
    INDEX `employees_branch_id_name_idx`(`branch_id`, `name`),
    PRIMARY KEY (`id`)
) DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci ENGINE=InnoDB;

-- Foreign keys. RESTRICT on DELETE is a deliberate product decision: a branch
-- delete must FAIL while customers/employees still point at it, instead of
-- cascading a silent data loss.
ALTER TABLE `customers`
    ADD CONSTRAINT `customers_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `employees`
    ADD CONSTRAINT `employees_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;
