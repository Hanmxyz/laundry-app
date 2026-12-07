-- Per-shift close grace.
--
-- A shift template is a DYNAMIC window: every branch defines its own hours
-- (a 05:30-13:45 morning shift, a 22:00-08:00 night shift, a two-hour
-- weekend window). The close rule, however, was the one fixed number in the
-- system: `CLOSE_GRACE_MINUTES = 60` in code, so every window of every branch
-- shared the same hour of tolerance.
--
-- That constant is wrong in both directions. On a two-hour shift the grace
-- covers half the shift, so a drawer counted long after the window is still
-- reported as punctual. On a twelve-hour shift an hour is tight enough that a
-- normal handover gets flagged `late`. The tolerance belongs to the shift it
-- describes, not to the module.
--
-- So the grace becomes a column: `endAt` still comes from the template's own
-- `start_time`/`end_time` (unchanged — the window was already dynamic), and the
-- lateness deadline becomes `endAt + close_grace_minutes`.
--
-- DEFAULT 60 preserves today's behaviour exactly, so no backfill is needed and
-- no existing closure changes meaning. 0 is legal and means "punctual only":
-- the close is accepted the moment the window ends and any later close is
-- flagged `late` — it is still never REFUSED, because refusing a late close
-- would leave the drawer unaccounted forever.
--
-- Hand-written on purpose: this database is Prisma-unmanaged, so `prisma
-- migrate dev` / `db push` never run here. Apply with the mysql client.

ALTER TABLE `shift_templates`
  ADD COLUMN `close_grace_minutes` INT NOT NULL DEFAULT 60 AFTER `end_time`;
