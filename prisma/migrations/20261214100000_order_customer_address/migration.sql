-- 20261214100000_order_customer_address
--
-- WHY THE ADDRESS IS SNAPSHOT ON THE ORDER AND NOT READ THROUGH `customer_id`
--
-- Same two reasons as `customer_phone` (20261202100000_order_customer_phone):
--
--   1. A WALK-IN HAS NO CUSTOMER ROW. `orders.customer_id` is NULL for a
--      customer who never registered, yet the cashier still takes a delivery /
--      pickup address at the counter. An address that only exists on
--      `customers.address` has nowhere to live for a walk-in, so the nota
--      itself must be able to carry it.
--
--   2. A NOTA MUST KEEP THE ADDRESS THAT WAS USED AT THE TIME. The customer may
--      move next month; a receipt reprinted after that must still show where
--      the laundry was actually collected from / delivered to. Snapshotting is
--      the same rule already applied to `orders.customer_phone` and to
--      `order_items.unit_price`: history is frozen on the row, never re-derived
--      from a mutable master.
--
-- The column is NULLABLE on purpose: an order created before this migration, or
-- one where neither a registered customer nor the cashier supplied an address,
-- has no address to show. NULL means "unknown", not "empty string".
--
-- 500 characters matches the customer write-side validation cap
-- (`customers.address` is TEXT in the master, but the API refuses anything over
-- 500 there), so a value that is legal on the customer form is always legal
-- here and no nota can be rejected for an address the register accepted.

ALTER TABLE `orders` ADD COLUMN `customer_address` VARCHAR(500) NULL AFTER `customer_phone`;

-- Backfill already-linked orders so existing notas can print an address without
-- a data-entry pass. `WHERE o.customer_address IS NULL` keeps the statement
-- idempotent: a re-run can never overwrite an address that was typed in later.
-- `AND c.address IS NOT NULL` keeps "unknown" as NULL instead of writing an
-- empty string.
UPDATE orders o
  JOIN customers c ON c.id = o.customer_id
  SET o.customer_address = c.address
  WHERE o.customer_address IS NULL
    AND c.address IS NOT NULL;
