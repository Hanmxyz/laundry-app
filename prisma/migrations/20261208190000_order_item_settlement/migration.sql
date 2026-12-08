-- Wave 13 — per-item settlement (partial pelunasan per line).
--
-- Today the money on a nota is tracked at the NOTA level only: `orders.paid_amount`
-- and `orders.bb_amount`. A customer who takes the soap home now and leaves the
-- wash behind cannot be represented, because there is nowhere to record WHICH
-- lines the money actually bought. This migration adds that marker.
--
-- A) order_items.net_amount — the line's own price after every discount bound to
--    it (`gross_amount - discount_amount`). It is STORED rather than computed on
--    read for one reason: `SUM(net_amount) = orders.total` has to stay true after
--    a catalogue promo is repriced or switched off. A computed value would move
--    with the promo catalogue and silently rewrite what a settled nota cost.
--
-- B) order_items.settled_at — NULL means this line is not paid yet. A line is
--    settled as a whole or not at all; there is no half-paid line anywhere in
--    this system, so a timestamp is enough state (no amount, no percentage).
--
-- C) payment_allocations — which payment bought which line. A row means "this
--    payment settled this line", and the money it records is exactly that line's
--    `net_amount`. The UNIQUE key is what makes a line settleable only once: a
--    second payment cannot allocate to the same line even if two tills race.
--
-- Backfill: every existing line was written with `gross_amount = subtotal` and
-- `discount_amount = 0.00`, so `net_amount = gross_amount - discount_amount`
-- mirrors the columns already on the row and leaves old notas self-consistent
-- (net = subtotal). `settled_at` stays NULL on every existing row on purpose: the
-- money those notas already took predates this feature, so inventing an
-- allocation for it would be a guess about which line was paid for.

-- ── A/B) order_items: the per-line settlement columns ──────────────────────

ALTER TABLE `order_items`
  -- The line's net price. Stored, not derived on read (see the banner above).
  ADD COLUMN `net_amount` DECIMAL(14, 2) NOT NULL DEFAULT 0.00 AFTER `discount_label`,
  -- NULL = unpaid. Stamped when a payment names this line.
  ADD COLUMN `settled_at` DATETIME(3) NULL AFTER `net_amount`;

-- Backfill: gross - discount, which for every pre-existing row is its subtotal.
UPDATE `order_items` SET `net_amount` = `gross_amount` - `discount_amount`;

-- A negative net would mean a discount bigger than the line's price, which the
-- promo cap already forbids. Enforced in the schema too, because
-- `payment_allocations.amount` is derived from this column and an allocation of
-- a negative amount would invert the ledger.
ALTER TABLE `order_items`
  ADD CONSTRAINT `order_items_net_amount_non_negative` CHECK (`net_amount` >= 0);

-- ── C) payment_allocations ─────────────────────────────────────────────────

CREATE TABLE `payment_allocations` (
  `id`            INT NOT NULL AUTO_INCREMENT,
  -- The money. RESTRICT, never CASCADE: deleting the payment that settled a line
  -- would erase the evidence that the line was paid for.
  `payment_id`    INT NOT NULL,
  -- The line it bought. RESTRICT for the same reason.
  `order_item_id` INT NOT NULL,
  -- Exactly the line's `net_amount` at settlement time. Stored so the allocation
  -- keeps saying what it paid even if the line is later re-priced.
  `amount`        DECIMAL(14, 2) NOT NULL,
  `created_at`    DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),
  -- One payment settles a given line at most once, and one line is settled by at
  -- most one payment — this key is the "no line is settled twice" invariant,
  -- enforced by the database rather than remembered by the write path.
  UNIQUE KEY `payment_allocations_payment_id_order_item_id_key` (`payment_id`, `order_item_id`),
  KEY `payment_allocations_order_item_id_idx` (`order_item_id`),

  -- Zero-money allocations are meaningless: a settled line was paid for.
  CONSTRAINT `payment_allocations_amount_positive` CHECK (`amount` > 0),
  CONSTRAINT `payment_allocations_payment_id_fkey`
    FOREIGN KEY (`payment_id`) REFERENCES `payments` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE,
  CONSTRAINT `payment_allocations_order_item_id_fkey`
    FOREIGN KEY (`order_item_id`) REFERENCES `order_items` (`id`)
    ON DELETE RESTRICT ON UPDATE CASCADE
) ENGINE = InnoDB;
