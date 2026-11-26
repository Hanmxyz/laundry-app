-- Migration: 20261126140000_master_catalogues
-- Phase 3A — global catalogue master data (units, categories, services, products).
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
--      is already present — scripts/migrations/apply-20261126140000-master-catalogues.sh,
--   3. record it as applied so Prisma's history matches reality:
--        npx prisma migrate resolve --applied 20261126140000_master_catalogues
--
-- `npx prisma generate` is always allowed and is required after this migration.
--
-- The table and column names below are the CONTRACT with prisma/schema.prisma:
-- each Prisma model carries `@@map("…")` and each field carries `@map("…")`, so
-- the DDL must use exactly the snake_case names declared there. Changing a name
-- in one place without the other breaks the Prisma client at runtime, not at
-- build time — so this file and schema.prisma are edited together or not at all.
--
-- Scope of this migration: FOUR tables and TWO enums only. All four tables are
-- GLOBAL master data owned by the central office — deliberately NO branch_id:
--   * units, categories  — shared lookup lists used by every branch;
--   * services           — one price list for every branch (pusat sets prices);
--   * products           — one central accessory catalogue. Per-branch stock
--                          arrives in a later phase (branch_stock), and the
--                          central `stock` counter only moves through the stock
--                          ledger, never through the product form.
-- They are declared global in scripts/audit/audit-tenant-scope.js with a reason.
-- ─────────────────────────────────────────────────────────────────────────────

-- CreateTable: units (shared measurement-unit lookup)
CREATE TABLE `units` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `status` ENUM('ACTIVE', 'INACTIVE', 'PENDING') NOT NULL DEFAULT 'ACTIVE',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `units_code_key`(`code`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: categories (shared service/product category lookup)
CREATE TABLE `categories` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `description` TEXT NULL,
    `status` ENUM('ACTIVE', 'INACTIVE', 'PENDING') NOT NULL DEFAULT 'ACTIVE',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `categories_code_key`(`code`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: services (laundry service catalogue — pusat-owned price list)
-- The two inline ENUMs are Prisma's `UnitType` and `ServiceCategory`.
CREATE TABLE `services` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `unit_type` ENUM('KG', 'ITEM', 'COIN') NOT NULL,
    `category` ENUM('SELF_SERVICE', 'FULL_SERVICE', 'EXPRESS') NOT NULL,
    `price` DECIMAL(14, 2) NOT NULL,
    `is_active` BOOLEAN NOT NULL DEFAULT true,
    `description` TEXT NULL,
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `services_code_key`(`code`),
    INDEX `services_category_idx`(`category`),
    INDEX `services_is_active_idx`(`is_active`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- CreateTable: products (accessory catalogue — CENTRAL stock only)
-- `stock` is the central counter; `min_stock` is a reorder THRESHOLD.
CREATE TABLE `products` (
    `id` INTEGER NOT NULL AUTO_INCREMENT,
    `code` VARCHAR(191) NOT NULL,
    `name` VARCHAR(191) NOT NULL,
    `unit` VARCHAR(191) NOT NULL,
    `price` DECIMAL(14, 2) NOT NULL,
    `cost` DECIMAL(14, 2) NULL,
    `stock` INTEGER NOT NULL DEFAULT 0,
    `min_stock` INTEGER NOT NULL DEFAULT 0,
    `status` ENUM('ACTIVE', 'INACTIVE', 'PENDING') NOT NULL DEFAULT 'ACTIVE',
    `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
    `updated_at` DATETIME(3) NOT NULL,

    UNIQUE INDEX `products_code_key`(`code`),
    INDEX `products_status_idx`(`status`),
    PRIMARY KEY (`id`)
) ENGINE=InnoDB DEFAULT CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
