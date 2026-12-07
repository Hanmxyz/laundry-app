-- Shift closure settlement: `settled_at` and `late`.
--
-- A close is a SETTLEMENT, not just a snapshot: the moment that matters is
-- when the drawer was actually counted, not when the row was created. An auto
-- close (the last staff member clocking out) freezes the recap without a
-- count, so it must be able to say "closed, not settled yet".
--
--   settled_at NULL  = closed but the drawer has not been counted
--   late       NULL  = not settled yet (NULL is NOT the same as "on time")
--   late       0     = settled within CLOSE_GRACE_MINUTES of the window end
--   late       1     = settled past the grace window — allowed, only flagged
--
-- Both are nullable on purpose: an auto-closed shift sits in
-- CLOSED_UNSETTLED for as long as it takes the owner to count the money,
-- and `late` is decided by that count's timestamp, then frozen. Existing rows
-- keep NULL in both columns, which reads correctly as "we never recorded it".
--
-- Hand-written on purpose: this database is Prisma-unmanaged, so `prisma
-- migrate dev` / `db push` never run here. Apply with the mysql client.

-- A) Settlement instant and the lateness flag derived from it.
--    DATETIME(3) matches every other timestamp on this table (`closed_at`).
ALTER TABLE `shift_closures`
  ADD COLUMN `settled_at` DATETIME(3) NULL AFTER `variance`,
  ADD COLUMN `late`       TINYINT(1) NULL AFTER `settled_at`;
