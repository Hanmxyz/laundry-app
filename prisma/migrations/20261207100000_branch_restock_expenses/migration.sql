-- Branch restock expenses.
--
-- A branch expense gains a MODE: OPERATIONAL (money out, shelf untouched) or
-- RESTOCK (money out AND the shelf counter goes up). Default OPERATIONAL keeps
-- every existing row and every existing client working with zero changes.
--
-- Hand-written on purpose: this database is Prisma-unmanaged, so `prisma
-- migrate dev` / `db push` never run here. Apply with the mysql client.

-- A) Expense mode.
ALTER TABLE `expenses`
  ADD COLUMN `expense_kind` ENUM('OPERATIONAL','RESTOCK') NOT NULL DEFAULT 'OPERATIONAL' AFTER `branch_id`;

-- B) Restock lines: one row per item on the purchase.
--
-- No stored subtotal: it is quantity x unit_cost, computed by the domain
-- builder. A stored copy can disagree with its inputs; a computed one cannot.
CREATE TABLE `expense_items` (
  `id`         INT NOT NULL AUTO_INCREMENT,
  `expense_id` INT NOT NULL,
  `service_id` INT NOT NULL,
  `quantity`   INT NOT NULL,
  `unit_cost`  DECIMAL(14,2) NOT NULL,
  `created_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  UNIQUE INDEX `expense_items_expense_id_service_id_key` (`expense_id`, `service_id`),
  INDEX `expense_items_service_id_idx` (`service_id`),

  CONSTRAINT `expense_items_quantity_positive` CHECK (`quantity` > 0),
  CONSTRAINT `expense_items_unit_cost_non_negative` CHECK (`unit_cost` >= 0),

  CONSTRAINT `expense_items_expense_id_fkey`
    FOREIGN KEY (`expense_id`) REFERENCES `expenses` (`id`)
    ON DELETE CASCADE ON UPDATE CASCADE,
  CONSTRAINT `expense_items_service_id_fkey`
    FOREIGN KEY (`service_id`) REFERENCES `services` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE = InnoDB;

-- C) Movement types for a purchase and its reversal.
--
-- PURCHASE is not TRANSFER_IN (a transfer comes from another branch, not a
-- supplier) and not ADJUSTMENT (that means a human corrected the count, which
-- is exactly what a restock is not). PURCHASE_VOID reverses a voided purchase.
ALTER TABLE `stock_movements`
  MODIFY COLUMN `type` ENUM('OPENING','ADJUSTMENT','SALE','RESTORE','TRANSFER_IN','TRANSFER_OUT','PURCHASE','PURCHASE_VOID') NOT NULL;
