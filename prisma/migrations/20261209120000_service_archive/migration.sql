-- Wave 15 — the third state: ARCHIVED (soft delete for the service catalogue).
--
-- A service had two states, both carried by `services.is_active`: ACTIVE (on
-- sale) and INACTIVE (retired centrally, reversible). There was no way to say
-- "remove this from the catalogue for good" — and a physical DELETE is not an
-- option, because six tables point at `services` and every one of them is
-- ON DELETE RESTRICT:
--
--   order_items.service_id            branch_service_prices.service_id
--   price_histories.service_id        stock_movements.service_id
--   branch_stocks.service_id          expense_items.service_id
--
-- MySQL refuses the delete with 1451 before `order_items` is even reached, and
-- forcing it by dropping the keys would orphan every historical nota line — a
-- nota is a legal document, and `order_items` stores only a snapshot of name and
-- price, not the service row itself. So the row stays and the STATE moves.
--
-- A) archived_at — NULL = live (ACTIVE or INACTIVE). Non-NULL = ARCHIVED.
--    A timestamp instead of a third boolean because the operator needs to know
--    WHEN a service left the catalogue, and because two booleans would allow the
--    impossible combination `is_active = 1, archived = 1`.
--
-- B) archived_by — who pressed the button. No foreign key on purpose: this is
--    audit data on a row that must survive account churn, and the archive write
--    must never fail because a user row was removed first.
--
-- The three states are then derived, never stored twice:
--    archived_at IS NOT NULL                     -> ARCHIVED  (terminal)
--    archived_at IS NULL AND is_active = 1       -> ACTIVE    (sellable)
--    archived_at IS NULL AND is_active = 0       -> INACTIVE  (reversible)
--
-- `is_active` is NOT touched by this migration and stays the central retirement
-- flag. The archive write sets `is_active = 0` alongside the timestamp so every
-- existing query that only knows about `is_active` keeps refusing the row; the
-- new guard on `archived_at` is what makes the state terminal.
--
-- Backfill: none. Every existing row is live by definition — no service has ever
-- been archived, because until now there was nowhere to record it.

-- ── services: the archive columns ──────────────────────────────────────────

ALTER TABLE `services`
  -- NULL = live. Non-NULL = archived, and archived is terminal.
  ADD COLUMN `archived_at` DATETIME(3) NULL AFTER `description`,
  -- Who archived it. Deliberately not a foreign key (see the banner above).
  ADD COLUMN `archived_by` INT NULL AFTER `archived_at`,
  -- Every catalogue read filters `archived_at IS NULL`, so the column is on the
  -- hot path of the kasir picker and the resolved price list.
  ADD INDEX `services_archived_at_idx` (`archived_at`);
