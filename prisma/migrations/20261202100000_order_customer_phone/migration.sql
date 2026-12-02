-- 20261202100000_order_customer_phone
--
-- WHY THE PHONE IS SNAPSHOT ON THE ORDER AND NOT READ THROUGH `customer_id`
--
-- Two reasons, both operational:
--
--   1. A WALK-IN HAS NO CUSTOMER ROW. `orders.customer_id` is NULL for a
--      customer who never registered, yet the cashier still needs to reach that
--      person on WhatsApp when the laundry is ready. A number that only exists
--      on `customers.phone` has nowhere to live for a walk-in, so the nota
--      itself must be able to carry it.
--
--   2. A NOTA MUST KEEP THE NUMBER THAT WAS USED AT THE TIME. The customer may
--      change their number tomorrow; a receipt reprinted next month must still
--      show the number the shop actually contacted. Snapshotting is the same
--      rule already applied to `order_items.name` and `order_items.unit_price`:
--      history is frozen on the row, never re-derived from a mutable master.
--
-- The column is NULLABLE on purpose: an order created before this migration, or
-- one where neither a registered customer nor the cashier supplied a number, has
-- no phone to show. NULL means "unknown", not "empty string".

ALTER TABLE orders ADD COLUMN customer_phone VARCHAR(32) NULL AFTER customer_name;

-- Backfill already-linked orders so existing notas can be WhatsApp'd without a
-- data-entry pass. `WHERE o.customer_phone IS NULL` keeps the statement
-- idempotent: a re-run can never overwrite a number that was typed in later.
UPDATE orders o
  JOIN customers c ON c.id = o.customer_id
  SET o.customer_phone = c.phone
  WHERE o.customer_phone IS NULL;
