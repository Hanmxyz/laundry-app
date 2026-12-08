-- Wave 13 — LOAD promo (promo cuci-setrika per nota, member only).
--
-- A) load_promo_settings: the SINGLE global policy row (id = 1). NO branch_id,
--    for the same reason `promos` and `loyalty_settings` carry none: "every Nth
--    paid load is free" is a shop-wide marketing rule owned by the central
--    office, so a per-branch threshold would be a number that describes
--    nothing — two branches of the same shop would answer a different free-load
--    count for the same customer. The row is seeded HERE, by this migration, so
--    the API never has to carry a "create on first read" branch.
--
--    `paid_loads_before` is the DYNAMIC threshold: 5 means five PAID loads and
--    the sixth is free; 9 means nine paid loads and the tenth is free. There is
--    deliberately no hardcoded 5 or 6 anywhere in the code — the operator owns
--    this number.
--
--    `reward_amount` is a FIXED NOMINAL rupiah figure, not a percentage: the
--    cashier screen has to print an exact number, and the order write path caps
--    it at the discounted line's UNIT PRICE so a line can never go negative.
--
--    IMPORTANT: `is_active` ships as 0. The promo is OFF until the owner turns
--    it on — a migration must never start discounting notas on its own. Every
--    read path returns the flag so the client can hide the feature entirely.
--
-- B) order_items money columns. The reward is a LINE-LEVEL discount: Phase 2
--    writes it on the LOAD line itself and never spreads it across the other
--    lines of the nota. Storing it per line (instead of only on the order) is
--    what makes "one reward per nota, attached to the load line" a fact in the
--    ledger rather than a rule the code remembers.
--
--      gross_amount    — the line's price BEFORE any line-level discount
--                        (today: identical to `subtotal`);
--      discount_amount — the reward applied to THIS line (0.00 otherwise);
--      discount_label  — the human label printed on the nota, e.g.
--                        "PROMO LOAD GRATIS" (NULL when no discount).
--
--    The columns are added NOW, in the same migration as the settings table, so
--    the schema is written once: the counter below already reads
--    `discount_amount > 0` to decide how many rewards a customer has spent, and
--    Phase 2 only has to start writing the value.

-- ── A) load_promo_settings ─────────────────────────────────────────────────

CREATE TABLE `load_promo_settings` (
  -- Fixed singleton: the API reads row 1 and never inserts another.
  `id`                INT NOT NULL,
  -- Ships OFF: enabling the promo is the owner's decision, never a deploy's.
  `is_active`         TINYINT(1) NOT NULL DEFAULT 0,
  -- Paid loads a member must complete before the next one is free.
  `paid_loads_before` INT NOT NULL DEFAULT 5,
  -- Fixed nominal reward, capped at the load line's unit price at write time.
  `reward_amount`     DECIMAL(14, 2) NOT NULL DEFAULT 10000.00,
  `updated_by`        INT NULL,
  `updated_at`        DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3)
                                 ON UPDATE CURRENT_TIMESTAMP(3),

  PRIMARY KEY (`id`),

  CONSTRAINT `load_promo_settings_paid_loads_before_non_negative`
    CHECK (`paid_loads_before` >= 0),
  CONSTRAINT `load_promo_settings_reward_amount_non_negative`
    CHECK (`reward_amount` >= 0),
  CONSTRAINT `load_promo_settings_updated_by_fkey`
    FOREIGN KEY (`updated_by`) REFERENCES `users` (`id`)
    ON DELETE SET NULL ON UPDATE CASCADE
) ENGINE = InnoDB;

-- The singleton row, DISABLED. A fresh database answers GET
-- /api/load-promo-settings with isActive = false, paidLoadsBefore = 5,
-- rewardAmount = "10000.00" and nothing else has to be seeded.
INSERT INTO `load_promo_settings` (`id`, `is_active`, `paid_loads_before`, `reward_amount`)
VALUES (1, 0, 5, 10000.00);

-- ── B) order_items line-level money ────────────────────────────────────────

ALTER TABLE `order_items`
  -- The line price before the reward. Existing rows already carry their price
  -- in `subtotal`, so the backfill below keeps the ledger consistent instead of
  -- leaving a column of zeros that would read as "everything was free".
  ADD COLUMN `gross_amount`    DECIMAL(14, 2) NOT NULL DEFAULT 0.00 AFTER `subtotal`,
  -- The reward applied to this line. 0.00 = no reward. Phase 2 writes the
  -- capped nominal here; the counter reads `> 0` to count spent rewards.
  ADD COLUMN `discount_amount` DECIMAL(14, 2) NOT NULL DEFAULT 0.00 AFTER `gross_amount`,
  -- What the nota prints next to the discount (NULL when there is none).
  ADD COLUMN `discount_label`  VARCHAR(60) NULL AFTER `discount_amount`;

-- Backfill: every existing line was written without any line-level discount, so
-- its gross equals its subtotal and its discount is the 0.00 default.
UPDATE `order_items`
SET `gross_amount` = `subtotal`
WHERE `gross_amount` = 0.00;
