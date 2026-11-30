-- Wave 3 — void requests + expenses.
--
-- A) void_requests (Android: PermintaanVoid): a cashier asks for a nota to be
--    voided; an owner-equivalent approves or rejects. The void decision does NOT
--    extend the OrderStatus chain — the chain stays RECEIVED/PROCESSING/DONE/
--    PICKED_UP/CANCELLED. An APPROVED decision flips the order to CANCELLED and
--    stamps orders.voided_at / orders.void_request_id so the Wave 4 shift cash
--    rekap can exclude notas cancelled by an approved void (their payments must
--    not be counted in the drawer).
--
-- B) expenses (Android: Pengeluaran): a money-out line per branch. The category
--    is free text (LISTRIK/AIR/GAS/GAJI/LAINNYA, as the app types it) — no
--    lookup table. Soft delete is status = INACTIVE, never a DELETE.

CREATE TABLE `void_requests` (
  `id`            INT NOT NULL AUTO_INCREMENT,
  `branch_id`     INT NOT NULL,
  `order_id`      INT NOT NULL,
  `reason`        VARCHAR(255) NOT NULL,
  `requested_by`  INT NULL,
  `decision`      ENUM('PENDING','APPROVED','REJECTED') NOT NULL DEFAULT 'PENDING',
  `decided_by`    INT NULL,
  `decided_at`    DATETIME(3) NULL,
  `created_at`    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  INDEX `void_requests_branch_id_idx` (`branch_id`),
  INDEX `void_requests_order_id_idx` (`order_id`),
  INDEX `void_requests_branch_id_decision_idx` (`branch_id`, `decision`),

  CONSTRAINT `void_requests_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `void_requests_order_id_fkey`
    FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `void_requests_requested_by_fkey`
    FOREIGN KEY (`requested_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE,
  CONSTRAINT `void_requests_decided_by_fkey`
    FOREIGN KEY (`decided_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE = InnoDB;

CREATE TABLE `expenses` (
  `id`          INT NOT NULL AUTO_INCREMENT,
  `branch_id`   INT NOT NULL,
  `category`    VARCHAR(50) NOT NULL,
  `amount`      DECIMAL(14,2) NOT NULL,
  `note`        VARCHAR(255) NULL,
  `recorded_by` INT NULL,
  `recorded_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `status`      ENUM('ACTIVE','INACTIVE') NOT NULL DEFAULT 'ACTIVE',
  `created_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`  DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  INDEX `expenses_branch_id_recorded_at_idx` (`branch_id`, `recorded_at`),

  CONSTRAINT `expenses_amount_positive` CHECK (`amount` > 0),

  CONSTRAINT `expenses_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `expenses_recorded_by_fkey`
    FOREIGN KEY (`recorded_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE = InnoDB;

-- Approved voids mark the nota so the shift rekap can exclude its payments.
ALTER TABLE `orders`
  ADD COLUMN `voided_at` DATETIME(3) NULL,
  ADD COLUMN `void_request_id` INT NULL,
  ADD UNIQUE INDEX `orders_void_request_id_key` (`void_request_id`),
  ADD CONSTRAINT `orders_void_request_id_fkey`
    FOREIGN KEY (`void_request_id`) REFERENCES `void_requests` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE;
