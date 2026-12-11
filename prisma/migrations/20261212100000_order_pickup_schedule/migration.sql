-- Pickup schedule on the nota header (2026-12-12).
--
-- Two nullable header columns that carry the promise the cashier made at the
-- counter: WHICH DAY the laundry is due back (`pickup_date`) and WHICH
-- time-of-day window the customer was told (`pickup_slot`, PAGI / SORE /
-- MALAM). Both are printed on the nota so a reprint still shows the promise,
-- and neither is derived from the order lines.
--
-- NULL means "no schedule agreed" — every nota written before this migration
-- keeps NULL in both columns, and a kasir who does not promise a pickup writes
-- NULL. The API accepts the pair ALL-OR-NOTHING: a date without a slot, or a
-- slot without a date, is a 400, because a promise with only half a window is
-- not a promise the shop can keep.
--
-- `pickup_date` is a DATE, not a DATETIME: the promise is a calendar day in
-- Asia/Jakarta, and a timestamp would let a timezone shift move the printed day.
-- The API refuses a pickup date EARLIER than the nota business date.

ALTER TABLE `orders` ADD COLUMN `pickup_date` DATE NULL AFTER `garment_count`;

ALTER TABLE `orders` ADD COLUMN `pickup_slot` ENUM('PAGI','SORE','MALAM') NULL AFTER `pickup_date`;
