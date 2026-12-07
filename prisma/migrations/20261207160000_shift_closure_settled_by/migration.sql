-- Shift closure settlement: WHO counted the drawer (`settled_by`).
--
-- `settled_at` already says WHEN the drawer was counted, but not by whom. The
-- drawer is counted by the cashier who worked the shift — not only by the
-- owner — so the audit trail has to name the person, otherwise a variance
-- cannot be attributed to anybody.
--
--   settled_by NULL  = the row is still unsettled (auto-closed at logout)
--   settled_by <id>  = that user counted the drawer, once, at `settled_at`
--
-- Nullable on purpose: an auto-closed shift sits in CLOSED_UNSETTLED until a
-- cashier logs back in and counts the money. ON DELETE SET NULL matches
-- `closed_by` — removing a user must never delete the closure history that
-- user is part of, and the money facts stay correct without the name.
--
-- Hand-written on purpose: this database is Prisma-unmanaged, so `prisma
-- migrate dev` / `db push` never run here. Apply with the mysql client.

-- A) The settler. INT (not BIGINT) to match every other user FK on this schema.
ALTER TABLE `shift_closures`
  ADD COLUMN `settled_by` INT NULL AFTER `late`,
  ADD CONSTRAINT `fk_shift_closures_settled_by` FOREIGN KEY (`settled_by`) REFERENCES `users` (`id`) ON DELETE SET NULL ON UPDATE CASCADE;
