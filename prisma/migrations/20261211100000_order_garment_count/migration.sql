-- Garment count on the nota header (hanz, 2026-12-11).
--
-- `orders.garment_count` is the number of clothing PIECES the cashier counted
-- at receipt ("jumlah potong baju yang akan dicuci"). It is a HEADER-level
-- snapshot, deliberately NOT derived from the order lines: a line is a SERVICE
-- unit (2.5 KG of wash, 1 SASET of soap), so no line arithmetic can produce a
-- piece count. It is printed on the nota and summed in the reports.
--
-- 0 means "not counted" — every nota written before this column existed
-- backfills to 0 by the DEFAULT, and a kasir who skips the count writes 0.
-- The API accepts 0..999 whole pieces on create and refuses anything else.

ALTER TABLE `orders` ADD COLUMN `garment_count` INT UNSIGNED NOT NULL DEFAULT 0 AFTER `customer_phone`;
