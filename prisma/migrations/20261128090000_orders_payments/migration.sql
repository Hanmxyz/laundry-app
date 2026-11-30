-- Phase 6 — the nota (order), its lines, and the money received against it.
--
-- Three tables, and the reason each one exists:
--
--   orders       one printed nota. Carries the money totals, the lifecycle
--                status, and the shift it was written in.
--   order_items  what the customer is paying for. A line is EITHER a service
--                (cucian, priced per kg/piece) OR a product (an accessory sale
--                that also moves the branch shelf).
--   payments     money actually received. Split payment = several rows.
--
-- Three invariants are enforced by the DATABASE, not by application code,
-- because each one is a silent money bug if it ever slips through:
--
--   1. `bb_amount = total - paid_amount`. The receivable is never stored as an
--      independent number that could drift from the money received.
--   2. `total = subtotal - discount`. A nota cannot add up wrong.
--   3. An order_item is exactly one of service / product. A line that is both
--      double-counts revenue; a line that is neither prints an empty row.
--
-- `payments.amount` may never exceed the remaining balance — that is a
-- multi-row arithmetic check, so it lives in the usecase transaction, not here.
--
-- Cash handling: `tendered_amount` is what the customer handed over and
-- `change_amount` is the kembalian. Cash reconciliation sums `amount`, never
-- `tendered_amount`: the drawer takes tendered in and pays change out, so the
-- net effect on the drawer is exactly `amount`. QRIS has neither — a digital
-- transfer cannot produce change, and a CHECK refuses the fields outright.

CREATE TABLE `orders` (
  `id`             INT            NOT NULL AUTO_INCREMENT,
  `branch_id`      INT            NOT NULL,
  `code`           VARCHAR(20)    NOT NULL,
  `daily_seq`      INT            NOT NULL,
  `business_date`  DATE           NOT NULL,
  `shift_id`       INT            NOT NULL,
  `customer_id`    INT            NULL,
  `customer_name`  VARCHAR(150)   NOT NULL,
  `status`         ENUM('RECEIVED','PROCESSING','DONE','PICKED_UP','CANCELLED')
                                  NOT NULL DEFAULT 'RECEIVED',
  `received_at`    DATETIME(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `promised_at`    DATETIME(3)    NULL,
  `finished_at`    DATETIME(3)    NULL,
  `picked_up_at`   DATETIME(3)    NULL,
  `subtotal`       DECIMAL(14, 2) NOT NULL,
  `discount`       DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
  `total`          DECIMAL(14, 2) NOT NULL,
  `paid_amount`    DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
  `bb_amount`      DECIMAL(14, 2) NOT NULL DEFAULT 0.00,
  `notes`          TEXT           NULL,
  `created_by_id`  INT            NULL,
  `created_at`     DATETIME(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  `updated_at`     DATETIME(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  -- Each branch numbers its own receipts from 0001 every day, like the paper
  -- form. The pair is the identity so the same code can exist in two shops.
  UNIQUE KEY `orders_branch_id_code_key` (`branch_id`, `code`),
  -- Two concurrent cashiers must not mint the same daily sequence number.
  UNIQUE KEY `orders_branch_id_business_date_daily_seq_key` (`branch_id`, `business_date`, `daily_seq`),
  KEY `orders_branch_id_status_idx` (`branch_id`, `status`),
  KEY `orders_branch_id_received_at_idx` (`branch_id`, `received_at`),
  KEY `orders_branch_id_customer_id_idx` (`branch_id`, `customer_id`),
  KEY `orders_shift_id_idx` (`shift_id`),
  CONSTRAINT `orders_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `orders_shift_id_fkey`
    FOREIGN KEY (`shift_id`) REFERENCES `shift_sessions` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `orders_customer_id_fkey`
    FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `orders_money_check`
    CHECK (`subtotal` >= 0 AND `discount` >= 0 AND `total` = `subtotal` - `discount`),
  CONSTRAINT `orders_paid_bb_check`
    CHECK (`paid_amount` >= 0 AND `bb_amount` = `total` - `paid_amount`),
  CONSTRAINT `orders_daily_seq_check`
    CHECK (`daily_seq` > 0)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE `order_items` (
  `id`         INT            NOT NULL AUTO_INCREMENT,
  `branch_id`  INT            NOT NULL,
  `order_id`   INT            NOT NULL,
  `service_id` INT            NULL,
  `product_id` INT            NULL,
  `name`       VARCHAR(150)   NOT NULL,
  `qty`        DECIMAL(10, 3) NOT NULL,
  `unit_price` DECIMAL(14, 2) NOT NULL,
  `subtotal`   DECIMAL(14, 2) NOT NULL,
  `notes`      TEXT           NULL,
  `created_at` DATETIME(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `order_items_branch_id_idx` (`branch_id`),
  KEY `order_items_order_id_idx` (`order_id`),
  KEY `order_items_service_id_idx` (`service_id`),
  KEY `order_items_product_id_idx` (`product_id`),
  CONSTRAINT `order_items_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `order_items_order_id_fkey`
    FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `order_items_service_id_fkey`
    FOREIGN KEY (`service_id`) REFERENCES `services` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  CONSTRAINT `order_items_product_id_fkey`
    FOREIGN KEY (`product_id`) REFERENCES `products` (`id`)
    ON DELETE RESTRICT ON UPDATE RESTRICT,
  -- Exactly one source: `(a IS NULL) <> (b IS NULL)` is true only when one is
  -- NULL and the other is set.
  --
  -- WHY `ON UPDATE RESTRICT` ON THE TWO FKs ABOVE, while every other FK in this
  -- file cascades on update: MySQL refuses to create a CHECK constraint over a
  -- column that also participates in a foreign key with a referential action
  -- (error 3823 — `Column 'service_id' cannot be used in a check constraint:
  -- needed in a foreign key constraint ... referential action`). RESTRICT is
  -- not a stylistic choice here, it is the only action that coexists with the
  -- CHECK. It costs nothing: these keys reference `id`, an AUTO_INCREMENT that
  -- is never updated.
  CONSTRAINT `order_items_source_check`
    CHECK ((`service_id` IS NULL) <> (`product_id` IS NULL)),
  CONSTRAINT `order_items_qty_check`
    CHECK (`qty` > 0 AND `unit_price` >= 0),
  -- Rounding is pinned to 2 decimals so a 2.5 kg line at 7,000 totals 17,500.00
  -- and not something the database and the receipt disagree about.
  CONSTRAINT `order_items_subtotal_check`
    CHECK (`subtotal` = ROUND(`qty` * `unit_price`, 2))
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;

CREATE TABLE `payments` (
  `id`              INT            NOT NULL AUTO_INCREMENT,
  `branch_id`       INT            NOT NULL,
  `order_id`        INT            NOT NULL,
  `shift_id`        INT            NOT NULL,
  `method`          ENUM('CASH','QRIS') NOT NULL,
  `amount`          DECIMAL(14, 2) NOT NULL,
  `tendered_amount` DECIMAL(14, 2) NULL,
  `change_amount`   DECIMAL(14, 2) NULL,
  `reference`       VARCHAR(100)   NULL,
  `received_by_id`  INT            NULL,
  `paid_at`         DATETIME(3)    NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  PRIMARY KEY (`id`),
  KEY `payments_branch_id_paid_at_idx` (`branch_id`, `paid_at`),
  KEY `payments_order_id_idx` (`order_id`),
  -- The shift close sums CASH takings by shift, so method is in the index.
  KEY `payments_shift_id_method_idx` (`shift_id`, `method`),
  CONSTRAINT `payments_branch_id_fkey`
    FOREIGN KEY (`branch_id`) REFERENCES `branches` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `payments_order_id_fkey`
    FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `payments_shift_id_fkey`
    FOREIGN KEY (`shift_id`) REFERENCES `shift_sessions` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `payments_amount_check`
    CHECK (`amount` > 0),
  -- CASH: money was handed over, and it covers what is being applied.
  CONSTRAINT `payments_cash_check`
    CHECK (`method` <> 'CASH' OR (`tendered_amount` IS NOT NULL AND `tendered_amount` >= `amount`)),
  -- CASH: change is arithmetic, not a number the operator types.
  CONSTRAINT `payments_change_check`
    CHECK (`change_amount` IS NULL OR `change_amount` = `tendered_amount` - `amount`),
  -- QRIS: no notes to hand back, so no tendered and no change.
  CONSTRAINT `payments_qris_check`
    CHECK (`method` <> 'QRIS' OR (`tendered_amount` IS NULL AND `change_amount` IS NULL))
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_unicode_ci;
