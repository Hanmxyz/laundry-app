-- Per-branch service availability.
--
-- `services.is_active` is a GLOBAL switch: retiring a row there hides it from
-- every branch at once. That is the central office's kill switch and it must
-- stay that way — a single branch must not be able to change what the other
-- branches sell.
--
-- What was missing is the opposite direction: one branch wants to stop selling
-- a service the catalogue still offers (a bed cover its machine cannot handle,
-- an express tier it does not run). Before this column the only way to express
-- that was to retire the service globally, which punished every other branch.
--
-- So the effective availability of a service in a branch becomes:
--
--   sellable = services.is_active = 1 AND (row exists ? row.is_active = 1 : 1)
--
-- A MISSING row means "this branch has no opinion", which reads as active —
-- that is why the column defaults to 1 and why no backfill is needed. Rows
-- that already exist (price overrides) become active, preserving today's
-- behaviour exactly.
--
-- Hand-written on purpose: this database is Prisma-unmanaged, so `prisma
-- migrate dev` / `db push` never run here. Apply with the mysql client.

ALTER TABLE `branch_service_prices`
  ADD COLUMN `is_active` TINYINT(1) NOT NULL DEFAULT 1 AFTER `price`;
