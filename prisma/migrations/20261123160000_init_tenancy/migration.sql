-- Migration: 20261123160000_init_tenancy
-- Phase 1 — tenancy + identity (branches, roles, grants, users).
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
--      is already present — scripts/migrations/apply-20261123160000-init-tenancy.sh,
--   3. record it as applied so Prisma's history matches reality:
--        npx prisma migrate resolve --applied 20261123160000_init_tenancy
--
-- `npx prisma generate` is always allowed and is required after this migration.
--
-- The table and column names below are the CONTRACT with prisma/schema.prisma:
-- each Prisma model carries `@@map("…")` and each field carries `@map("…")`, so
-- the DDL must use exactly the snake_case names declared there. Changing a name
-- in one place without the other breaks the Prisma client at runtime, not at
-- build time — so this file and schema.prisma are edited together or not at all.
--
-- Scope of this migration: FIVE tables only. Every later model (shifts, orders,
-- payments, stock, services, …) arrives in its own later migration.
-- ─────────────────────────────────────────────────────────────────────────────

-- CreateTable: roles
-- NOTE: Role carries NO createdAt/updatedAt in schema.prisma, so this table
-- deliberately has neither column.
CREATE TABLE `roles` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `name` VARCHAR(191) NOT NULL,
    `is_super` BOOLEAN NOT NULL DEFAULT false,
    `scope_type` ENUM('ALL', 'BRANCH') NOT NULL DEFAULT 'BRANCH',
    `is_system` BOOLEAN NOT NULL DEFAULT false,

    UNIQUE INDEX `roles_name_key`(`name`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: branches
CREATE TABLE `branches` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `address` TEXT NULL,
    `phone` VARCHAR(191) NULL,
    `is_central` BOOLEAN NOT NULL DEFAULT false,
    `status` ENUM('ACTIVE', 'INACTIVE', 'PENDING') NOT NULL DEFAULT 'ACTIVE',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `branches_code_key`(`code`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: role_group_grants (LEVEL 1 — sidebar group visibility only;
-- presentational, never an enforcement point).
CREATE TABLE `role_group_grants` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `role_id` INTEGER NOT NULL,
    `group_key` VARCHAR(191) NOT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

    UNIQUE INDEX `role_group_grants_role_id_group_key_key`(`role_id`, `group_key`),
    PRIMARY KEY (`id`),
    CONSTRAINT `role_group_grants_role_id_fkey`
        FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`)
        ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: role_menu_grants (LEVEL 2+3 — the actual enforcement. `menu` must
-- be a MENU_KEYS entry from src/domain/permissions/menus.ts).
CREATE TABLE `role_menu_grants` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `role_id` INTEGER NOT NULL,
    `menu` VARCHAR(191) NOT NULL,
    `can_create` BOOLEAN NOT NULL DEFAULT false,
    `can_read` BOOLEAN NOT NULL DEFAULT false,
    `can_update` BOOLEAN NOT NULL DEFAULT false,
    `can_delete` BOOLEAN NOT NULL DEFAULT false,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `role_menu_grants_role_id_menu_key`(`role_id`, `menu`),
    PRIMARY KEY (`id`),
    CONSTRAINT `role_menu_grants_role_id_fkey`
        FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`)
        ON DELETE CASCADE ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: users
--
-- DELIBERATE WIDTH DEVIATION on `refresh_token`: Prisma would emit VARCHAR(191)
-- for a `String` field, but the value stored here is a signed JWT, which is
-- routinely 200+ characters. A VARCHAR(191) column would fail (or, with a
-- non-strict sql_mode, silently truncate) on the first login. VARCHAR(512)
-- keeps the column a plain `String?` for Prisma while leaving real headroom.
CREATE TABLE `users` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `branch_id` INTEGER NULL,
    `employee_id` INTEGER NULL,
    `name` VARCHAR(191) NOT NULL,
    `email` VARCHAR(191) NOT NULL,
    `phone` VARCHAR(191) NULL,
    `password` VARCHAR(191) NOT NULL,
    `status` ENUM('ACTIVE', 'INACTIVE', 'PENDING') NOT NULL DEFAULT 'ACTIVE',
    `role_id` INTEGER NULL,
    `refresh_token` VARCHAR(512) NULL,
    `token_version` INTEGER NOT NULL DEFAULT 0,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `users_employee_id_key`(`employee_id`),
    UNIQUE INDEX `users_email_key`(`email`),
    UNIQUE INDEX `users_phone_key`(`phone`),
    INDEX `users_branch_id_idx`(`branch_id`),
    PRIMARY KEY (`id`),
    CONSTRAINT `users_branch_id_fkey`
        FOREIGN KEY (`branch_id`) REFERENCES `branches`(`id`)
        ON DELETE SET NULL ON UPDATE CASCADE,
    CONSTRAINT `users_role_id_fkey`
        FOREIGN KEY (`role_id`) REFERENCES `roles`(`id`)
        ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
