-- Wave 5 — stock re-pointed to services + coin movements.
--
-- LOCKED DECISION (docs/android-mapping.md, hanz 2026-11-30): soap/softener are
-- `services` rows with category ITEM that track stock. The `products` table is
-- RETIRED and dropped; `branch_stocks` / `stock_movements` reference `services`
-- instead. Existing dev stock data is disposable — both stock tables are
-- truncated before the re-point.
--
-- Order items reference a service ONLY from now on: an ITEM-category service IS
-- the accessory sale. `order_items.product_id` and the either/or CHECK go away;
-- `service_id` becomes NOT NULL.
--
-- `stock_movements.type` gains RESTORE: an approved void of a stock-tracked
-- order puts the pieces back with a movement whose type says WHY (a restore),
-- distinct from a human's ADJUSTMENT.
--
-- `coin_movements` (Android: MutasiKoin) is the signed coin ledger per branch.
-- JUAL is written automatically by the order module (services.coin_out × qty)
-- and reversed on an approved void with a positive KOREKSI_AUDIT; the manual
-- types are PANEN_COIN_BOX / KOMPENSASI_MESIN_RUSAK / BELI_SUPPLIER /
-- KOREKSI_AUDIT via POST /api/coin-movements.

-- ── 1. Retire product-linked order lines ────────────────────────────────────
ALTER TABLE `order_items`
  DROP FOREIGN KEY `order_items_product_id_fkey`,
  DROP CHECK `order_items_source_check`,
  DROP INDEX `order_items_product_id_idx`,
  DROP COLUMN `product_id`,
  MODIFY COLUMN `service_id` INT NOT NULL;

-- ── 2. Re-point the stock ledger at services ────────────────────────────────
-- Dev data is disposable (locked decision): the old product-keyed rows cannot
-- be mapped onto services deterministically, so they go.
TRUNCATE TABLE `stock_movements`;
TRUNCATE TABLE `branch_stocks`;

ALTER TABLE `branch_stocks`
  DROP FOREIGN KEY `branch_stocks_product_id_fkey`,
  DROP INDEX `branch_stocks_branch_id_product_id_key`,
  DROP INDEX `branch_stocks_product_id_idx`,
  CHANGE COLUMN `product_id` `service_id` INT NOT NULL;

ALTER TABLE `branch_stocks`
  ADD UNIQUE KEY `branch_stocks_branch_id_service_id_key` (`branch_id`, `service_id`),
  ADD KEY `branch_stocks_service_id_idx` (`service_id`),
  ADD CONSTRAINT `branch_stocks_service_id_fkey`
    FOREIGN KEY (`service_id`) REFERENCES `services` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

ALTER TABLE `stock_movements`
  DROP FOREIGN KEY `stock_movements_product_id_fkey`,
  DROP INDEX `stock_movements_branch_id_product_id_created_at_idx`,
  CHANGE COLUMN `product_id` `service_id` INT NOT NULL;

ALTER TABLE `stock_movements`
  MODIFY COLUMN `type` ENUM('OPENING','ADJUSTMENT','SALE','RESTORE','TRANSFER_IN','TRANSFER_OUT') NOT NULL,
  ADD KEY `stock_movements_service_id_idx` (`service_id`),
  ADD KEY `stock_movements_branch_id_service_id_created_at_idx` (`branch_id`, `service_id`, `created_at`),
  ADD CONSTRAINT `stock_movements_service_id_fkey`
    FOREIGN KEY (`service_id`) REFERENCES `services` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT;

-- ── 3. Stock tracking metadata lives on the service ─────────────────────────
ALTER TABLE `services`
  ADD COLUMN `min_stock` INT NOT NULL DEFAULT 0 AFTER `tracks_stock`;

-- ── 4. The products table is gone ───────────────────────────────────────────
DROP TABLE `products`;

-- ── 5. Coin movements (Android: MutasiKoin) ─────────────────────────────────
CREATE TABLE `coin_movements` (
  `id`          INT NOT NULL AUTO_INCREMENT,
  `branch_id`   INT NOT NULL,
  `type`        ENUM('JUAL','PANEN_COIN_BOX','KOMPENSASI_MESIN_RUSAK','BELI_SUPPLIER','KOREKSI_AUDIT') NOT NULL,
  -- SIGNED delta against the machine-drawer coin stock: BELI_SUPPLIER adds
  -- (positive); JUAL / PANEN_COIN_BOX / KOMPENSASI_MESIN_RUSAK remove
  -- (negative); KOREKSI_AUDIT is free-signed.
  `quantity`    INT NOT NULL,
  -- The nota a system-generated JUAL (or its void reversal) belongs to.
  `order_id`    INT NULL,
  `actor_id`    INT NULL,
  `note`        VARCHAR(255) NULL,
  `created_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  KEY `coin_movements_branch_id_created_at_idx` (`branch_id`, `created_at`),
  KEY `coin_movements_order_id_idx` (`order_id`),
  KEY `coin_movements_actor_id_idx` (`actor_id`),

  CONSTRAINT `coin_movements_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `coin_movements_order_id_fkey`
    FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`)
    ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT `coin_movements_actor_id_fkey`
    FOREIGN KEY (`actor_id`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE RESTRICT,
  CONSTRAINT `coin_movements_quantity_nonzero_chk` CHECK (`quantity` <> 0)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
