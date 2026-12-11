-- Exact pickup clock time on the nota header (2026-12-12).
--
-- The pickup schedule already carries WHICH DAY (`pickup_date`) and WHICH
-- time-of-day window (`pickup_slot`). The nota the shop actually prints shows a
-- clock time next to the window — `Diambil : 12 Des, Sore 15:30` — so the hour
-- has to be a stored fact rather than something a device invents from the slot.
--
-- `pickup_time` is TIME, not DATETIME: only the wall clock of that day matters,
-- and a DATETIME would duplicate the date already held in `pickup_date` and let
-- the two disagree after an edit.
--
-- NULL means the shop promised a window but no exact hour, which is what every
-- row written before this migration carries. A non-NULL value without
-- `pickup_date` and `pickup_slot` is refused by the API: an hour with no day is
-- not a schedule, and the nota could not print it.

ALTER TABLE `orders` ADD COLUMN `pickup_time` TIME NULL AFTER `pickup_slot`;
