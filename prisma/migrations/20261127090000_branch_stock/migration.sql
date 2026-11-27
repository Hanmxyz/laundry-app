-- Phase 4 — per-branch stock, entered manually, with an append-only history.
--
-- Design decision (hanz, 2026-11-27): each branch counts its own shelf. There is
-- no central warehouse pool to transfer from, so `branch_stocks.quantity` is
-- WRITTEN MANUALLY by the branch instead of being derived from transfers.
--
-- Manual does not mean unrecorded. Every change writes a `stock_movements` row
-- carrying the signed delta AND the before/after counters, so any number on the
-- shelf can be explained by replaying its history.
--
-- `products.stock` (the central counter) is left in place but is NOT consulted
-- when selling: branch availability comes from `branch_stocks`.

CREATE TABLE `branch_stocks` (
  `id`         INT          NOT NULL AUTO_INCREMENT,
  `branch_id`  INT          NOT NULL,
  `product_id` INT          NOT NULL,
  `quantity`   INT          NOT NULL DEFAULT 0,
  `created_at` DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at` DATETIME(3)  NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  -- One counter per product per branch: the pair is the identity, so a branch
  -- can never accumulate two rows for the same item.
  UNIQUE KEY `branch_stocks_branch_id_product_id_key` (`branch_id`, `product_id`),
  KEY `branch_stocks_branch_id_idx` (`branch_id`),
  KEY `branch_stocks_product_id_idx` (`product_id`),
  CONSTRAINT `branch_stocks_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `branch_stocks_product_id_fkey`
    FOREIGN KEY (`product_id`) REFERENCES `products` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE `stock_movements` (
  `id`              INT         NOT NULL AUTO_INCREMENT,
  `branch_id`       INT         NOT NULL,
  `product_id`      INT         NOT NULL,
  `type`            ENUM('OPENING','ADJUSTMENT','SALE','TRANSFER_IN','TRANSFER_OUT') NOT NULL,
  -- Signed delta: +12 when counting in, -3 when selling or correcting down.
  `quantity`        INT         NOT NULL,
  -- Stored so `quantity_before + quantity = quantity_after` is verifiable per
  -- row without replaying the whole table.
  `quantity_before` INT         NOT NULL,
  `quantity_after`  INT         NOT NULL,
  `note`            VARCHAR(255) NULL,
  `created_by_id`   INT         NULL,
  `created_at`      DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `stock_movements_branch_id_created_at_idx` (`branch_id`, `created_at`),
  KEY `stock_movements_branch_id_product_id_created_at_idx` (`branch_id`, `product_id`, `created_at`),
  CONSTRAINT `stock_movements_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `stock_movements_product_id_fkey`
    FOREIGN KEY (`product_id`) REFERENCES `products` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  -- A zero-quantity movement is a no-op row; refuse it at the storage layer so
  -- the history stays a list of real changes.
  CONSTRAINT `stock_movements_quantity_nonzero_chk` CHECK (`quantity` <> 0),
  CONSTRAINT `stock_movements_after_math_chk` CHECK (`quantity_before` + `quantity` = `quantity_after`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
