-- Wave 4 — shift_closures (Android: TutupKasir).
--
-- A shift-close SNAPSHOT per (branch, business_date, shift_template). The
-- server recomputes the rekap from orders/payments/expenses at close time and
-- freezes it here; the client never supplies the takings. `physical_cash`
-- (uangFisik) is the only client number; `variance = physical_cash - cash` is
-- computed server-side before insert.
--
-- One closure per branch+date+shift: UNIQUE(branch_id, business_date,
-- shift_template_id) — a second close is a 409. Rows are immutable history:
-- the API exposes no update/delete path.
--
-- TENANT-SCOPED: branch_id NOT NULL, indexed (leading column of the unique
-- index AND of the branch_id+business_date index), FK ON DELETE RESTRICT.

CREATE TABLE `shift_closures` (
  `id`                INT NOT NULL AUTO_INCREMENT,
  `branch_id`         INT NOT NULL,
  `business_date`     DATE NOT NULL,
  `shift_template_id` INT NOT NULL,
  `cash`              DECIMAL(14,2) NOT NULL,
  `qris`              DECIMAL(14,2) NOT NULL,
  `receivable`        DECIMAL(14,2) NOT NULL,
  `expenses`          DECIMAL(14,2) NOT NULL,
  `order_count`       INT NOT NULL,
  `physical_cash`     DECIMAL(14,2) NULL,
  `variance`          DECIMAL(14,2) NULL,
  `snapshot`          JSON NOT NULL,
  `closed_by`         INT NULL,
  `closed_at`         DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `created_at`        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  UNIQUE INDEX `shift_closures_branch_id_business_date_shift_template_id_key`
    (`branch_id`, `business_date`, `shift_template_id`),
  INDEX `shift_closures_branch_id_business_date_idx` (`branch_id`, `business_date`),
  INDEX `shift_closures_shift_template_id_idx` (`shift_template_id`),

  CONSTRAINT `shift_closures_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `shift_closures_shift_template_id_fkey`
    FOREIGN KEY (`shift_template_id`) REFERENCES `shift_templates` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `shift_closures_closed_by_fkey`
    FOREIGN KEY (`closed_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE = InnoDB;
