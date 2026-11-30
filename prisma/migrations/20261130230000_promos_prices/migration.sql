-- Wave 6 — promos + branch price overrides + price history.
--
-- A) promos (Android: Promo): a central-office marketing rule. NO branch_id —
--    like `services`, the price domain is owned by the central office, so a
--    promo applies to every branch equally and is written super-admin only.
--    `value` is a PERSENTASE percentage (1-100) or a JUMLAH rupiah amount.
--    `days` is a JSON array of English day abbreviations (empty = every day),
--    stored as JSON so the schema stays open to the app's day list without an
--    enum migration per locale.
--
-- B) branch_service_prices (Android: HargaOutlet): an OPTIONAL per-branch
--    price override for one service. The effective price of a service in a
--    branch = override ?? services.price. UNIQUE (branch_id, service_id) so a
--    branch holds at most one override per service.
--
-- C) price_histories (Android: PerubahanHarga / RiwayatHarga): append-only
--    audit trail of every price change. branch_id NULL = a BASE (catalogue)
--    change, which affects every branch; non-NULL = an override change for
--    that branch. Rows are IMMUTABLE: no update, no delete, no write route —
--    the only writers are the service PUT and the override upsert, inside
--    their own transactions.

-- ── A) promos ───────────────────────────────────────────────────────────────

CREATE TABLE `promos` (
  `id`          INT NOT NULL AUTO_INCREMENT,
  `name`        VARCHAR(100) NOT NULL,
  `type`        ENUM('PERSENTASE','JUMLAH') NOT NULL,
  `value`       DECIMAL(14,2) NOT NULL,
  `target_type` ENUM('LAYANAN','KATEGORI') NOT NULL,
  -- A service code (LAYANAN) or a category name (KATEGORI); existence is
  -- validated in the usecase against the live catalogue.
  `target_ref`  VARCHAR(100) NOT NULL,
  -- JSON array of 'MON','TUE','WED','THU','FRI','SAT','SUN'; [] = every day.
  `days`        JSON NOT NULL,
  -- NULL = the whole day / no date window.
  `time_start`  TIME NULL,
  `time_end`    TIME NULL,
  `date_start`  DATE NULL,
  `date_end`    DATE NULL,
  `is_active`   TINYINT(1) NOT NULL DEFAULT 1,
  `created_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  INDEX `promos_is_active_idx` (`is_active`),
  INDEX `promos_target_idx` (`target_type`, `target_ref`),

  CONSTRAINT `promos_value_positive` CHECK (`value` > 0),
  -- A percentage promo may never exceed 100 percent.
  CONSTRAINT `promos_persentase_cap` CHECK (`type` <> 'PERSENTASE' OR `value` <= 100),
  -- A time window, when present, is ordered.
  CONSTRAINT `promos_time_ordered` CHECK (`time_start` IS NULL OR `time_end` IS NULL OR `time_start` <> `time_end`),
  CONSTRAINT `promos_date_ordered` CHECK (`date_start` IS NULL OR `date_end` IS NULL OR `date_start` <= `date_end`)
) ENGINE = InnoDB;

-- ── B) branch_service_prices ────────────────────────────────────────────────

CREATE TABLE `branch_service_prices` (
  `id`         INT NOT NULL AUTO_INCREMENT,
  `branch_id`  INT NOT NULL,
  `service_id` INT NOT NULL,
  `price`      DECIMAL(14,2) NOT NULL,
  `updated_by` INT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  UNIQUE INDEX `branch_service_prices_branch_id_service_id_key` (`branch_id`, `service_id`),
  INDEX `branch_service_prices_service_id_idx` (`service_id`),

  CONSTRAINT `branch_service_prices_price_positive` CHECK (`price` > 0),

  CONSTRAINT `branch_service_prices_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `branch_service_prices_service_id_fkey`
    FOREIGN KEY (`service_id`) REFERENCES `services` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `branch_service_prices_updated_by_fkey`
    FOREIGN KEY (`updated_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE = InnoDB;

-- ── C) price_histories ──────────────────────────────────────────────────────

CREATE TABLE `price_histories` (
  `id`           INT NOT NULL AUTO_INCREMENT,
  `service_id`   INT NOT NULL,
  -- NULL = a BASE (catalogue) price change — visible to every branch because it
  -- affects every branch. Non-NULL = an override change for that branch.
  `branch_id`    INT NULL,
  `old_price`    DECIMAL(14,2) NULL,
  `new_price`    DECIMAL(14,2) NOT NULL,
  `changed_by`   INT NULL,
  `effective_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `created_at`   DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  INDEX `price_histories_service_id_effective_at_idx` (`service_id`, `effective_at`),
  INDEX `price_histories_branch_id_idx` (`branch_id`),

  CONSTRAINT `price_histories_service_id_fkey`
    FOREIGN KEY (`service_id`) REFERENCES `services` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `price_histories_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `price_histories_changed_by_fkey`
    FOREIGN KEY (`changed_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE = InnoDB;

-- ── D) order_items subtotal semantics ───────────────────────────────────────
-- Wave 6 order lines are priced through the promo resolver, so the persisted
-- `subtotal` is the POST-promo amount the customer is charged (gross - the
-- winning promo's discount), no longer the plain `qty x unit_price`. The old
-- CHECK enforced the plain product and would reject every discounted line;
-- it is replaced by a floor: a charged line is never negative and never
-- above its own gross.
ALTER TABLE `order_items`
  DROP CHECK `order_items_subtotal_check`;

ALTER TABLE `order_items`
  ADD CONSTRAINT `order_items_subtotal_floor`
    CHECK (`subtotal` >= 0 AND `subtotal` <= ROUND(`qty` * `unit_price`, 2));

