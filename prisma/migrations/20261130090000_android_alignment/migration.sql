-- Wave 1 — Android app schema alignment (docs/android-mapping.md).
--
-- The Android app's concepts map onto this schema (Fase 0 mapping):
--   - Shift = a per-branch TIME TEMPLATE (nama, jamMulai, jamSelesai), never
--     opened/closed -> NEW table `shift_templates`. The existing
--     `shift_sessions` / `stock_opname_lines` are NOT dropped yet (later wave);
--     `orders.shift_id` keeps pointing at `shift_sessions` until the code is
--     switched.
--   - A service may be a stock-tracked ITEM (soap/softener) -> new columns
--     `tracks_stock`, `coin_out`, `duration_min`, `sort_order`, and the enums
--     gain SASET (unit) and ITEM (category).
--   - Branch opening hours are display-only -> `branches.open_time/close_time`.
--   - Order lines keep the app's `urutan` -> `order_items.sort_order`.

-- ---------------------------------------------------------------------------
-- shift_templates: a named time window per branch. Midnight-crossing is
-- allowed (end_time < start_time), so NO check constraint forces an ordering.
-- ---------------------------------------------------------------------------
CREATE TABLE `shift_templates` (
  `id`         INT          NOT NULL AUTO_INCREMENT,
  `branch_id`  INT          NOT NULL,
  `name`       VARCHAR(100) NOT NULL,
  `start_time` TIME         NOT NULL,
  `end_time`   TIME         NOT NULL,
  `is_active`  TINYINT(1)   NOT NULL DEFAULT 1,
  `created_at` DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  UNIQUE KEY `shift_templates_branch_id_name_key` (`branch_id`, `name`),
  KEY `shift_templates_branch_id_idx` (`branch_id`),
  CONSTRAINT `shift_templates_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

-- ---------------------------------------------------------------------------
-- services: stock-tracked ITEM support + Android display fields.
-- Enum ALTERs rewrite the full member list — the only way to extend a MySQL
-- ENUM — so every existing member is kept and the new one appended.
-- ---------------------------------------------------------------------------
ALTER TABLE `services`
  MODIFY COLUMN `unit_type` ENUM('KG','ITEM','COIN','SASET') NOT NULL,
  MODIFY COLUMN `category`  ENUM('SELF_SERVICE','FULL_SERVICE','EXPRESS','ITEM') NOT NULL,
  ADD COLUMN `tracks_stock` TINYINT(1) NOT NULL DEFAULT 0,
  ADD COLUMN `coin_out`     INT        NOT NULL DEFAULT 0,
  ADD COLUMN `duration_min` INT        NOT NULL DEFAULT 0,
  ADD COLUMN `sort_order`   INT        NOT NULL DEFAULT 0;

-- Branch opening hours (display only; the app shows jamBukaMulai/Tutup).
ALTER TABLE `branches`
  ADD COLUMN `open_time`  TIME NULL,
  ADD COLUMN `close_time` TIME NULL;

-- The app's BarisNota carries `urutan` (row order on the printed nota).
ALTER TABLE `order_items`
  ADD COLUMN `sort_order` INT NOT NULL DEFAULT 0;
