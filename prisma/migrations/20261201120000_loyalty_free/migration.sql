-- Wave 7 — loyalty free transactions (nota gratis member).
--
-- A) loyalty_settings: the SINGLE global threshold row (id = 1). One free nota
--    per N qualified orders per customer. NO branch_id — the loyalty programme
--    is a shop-wide policy owned by the central office (like `promos`, the
--    marketing domain is pusat-owned), so a per-branch threshold would be a
--    number that describes nothing. Written super-admin only; read by every
--    role that serves customers. The row is seeded by the apply script, so the
--    counter never has to handle "no settings row yet".
--
-- B) orders.is_free: marks a nota written as a REDEEMED loyalty slot. A free
--    nota is total = 0, paid_amount = 0, status = LUNAS at creation, and it
--    consumes one free slot the moment it is written. Whether it counts as
--    consumed is DERIVED (never stored): is_free = 1 AND status <> 'CANCELLED'.
--    An approved void flips the order to CANCELLED, so the slot returns by
--    itself — no extra state to maintain.
--
--    orders.customer_id ALREADY EXISTS (Phase 6): a nota may already point at
--    a customer row, so this migration adds no customer link — it only adds
--    the free marker on top of it.

-- ── A) loyalty_settings ────────────────────────────────────────────────────

CREATE TABLE `loyalty_settings` (
  -- Fixed singleton: the API reads row 1 and never inserts another.
  `id`         INT NOT NULL,
  -- One free nota per N qualified orders. Default 10: the paper punch-card.
  `free_every` INT NOT NULL DEFAULT 10,
  `updated_by` INT NULL,
  `updated_at` DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                             ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),

  CONSTRAINT `loyalty_settings_free_every_positive` CHECK (`free_every` >= 1),
  CONSTRAINT `loyalty_settings_updated_by_fkey`
    FOREIGN KEY (`updated_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE = InnoDB;

-- The singleton row. The apply script inserts it here so the API — and every
-- test — always finds free_every = 10 without a "create on first read" branch.
INSERT INTO `loyalty_settings` (`id`, `free_every`) VALUES (1, 10);

-- ── B) orders.is_free ───────────────────────────────────────────────────────

ALTER TABLE `orders`
  ADD COLUMN `is_free` TINYINT(1) NOT NULL DEFAULT 0 AFTER `customer_id`;

-- A free nota carries no money by construction: total = 0, paid = 0, so both
-- CHECK constraints (`total = subtotal - discount`, `bb_amount = total -
-- paid_amount`) already hold. The marker only says WHY the money is zero, so
-- the counter can distinguish "redeemed a slot" from "genuinely free service"
-- (a free service is not a thing this system sells).
