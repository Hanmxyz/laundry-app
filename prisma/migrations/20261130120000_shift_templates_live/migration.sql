-- Wave 2 — shift templates go live: shift sessions and the opname lines they
-- carried are removed, and orders/payments now hang off shift_templates.
--
-- Why the old model goes away: a shift is no longer a SESSION a cashier opens
-- and closes; it is a named TIME WINDOW (shift_templates) per branch. An order
-- is attributed to the window that covered the write time, so there is no open
-- shift row for `orders.shift_id` to point at. The one-open-shift enforcement
-- (stored generated column + unique index from 20261127140000_shift_opname) is
-- dropped together with the table that owned it.
--
-- DATA NOTE: the existing rows reference shift_sessions ids, which no longer
-- mean anything. The dev database holds disposable seed data only, so orders,
-- order_items and payments are TRUNCATED before the FKs are re-pointed. This
-- migration is NOT safe for a database that holds real order history.

-- 1. Clear data that references shift_sessions (children first).
SET FOREIGN_KEY_CHECKS = 0;
TRUNCATE TABLE `payments`;
TRUNCATE TABLE `order_items`;
TRUNCATE TABLE `orders`;
SET FOREIGN_KEY_CHECKS = 1;

-- 2. Drop the FKs that pointed at shift_sessions.
ALTER TABLE `orders`   DROP FOREIGN KEY `orders_shift_id_fkey`;
ALTER TABLE `payments` DROP FOREIGN KEY `payments_shift_id_fkey`;

-- 3. Re-point both FKs at shift_templates(id). The existing indexes
--    (`orders_shift_id_idx`, `payments_shift_id_method_idx`) survive the FK
--    swap and still serve the new relation.
ALTER TABLE `orders`
  ADD CONSTRAINT `orders_shift_id_fkey`
  FOREIGN KEY (`shift_id`) REFERENCES `shift_templates` (`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE `payments`
  ADD CONSTRAINT `payments_shift_id_fkey`
  FOREIGN KEY (`shift_id`) REFERENCES `shift_templates` (`id`)
  ON DELETE RESTRICT ON UPDATE CASCADE;

-- 4. Widen orders.code for the IST-YYYYMMDD-NNN nota format.
ALTER TABLE `orders` MODIFY COLUMN `code` VARCHAR(32) NOT NULL;

-- 5. Remove the session tables. The one-open-shift generated column and its
--    unique index die with shift_sessions.
DROP TABLE `stock_opname_lines`;
DROP TABLE `shift_sessions`;
