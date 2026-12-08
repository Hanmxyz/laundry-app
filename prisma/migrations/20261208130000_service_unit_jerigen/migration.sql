-- The database is Prisma-UNMANAGED, so this DDL is applied by hand with the
-- mysql CLI (never `prisma migrate` / `db push`):
--   mysql -uroot -p"$PW" laundry_db < prisma/migrations/20261208130000_service_unit_jerigen/migration.sql
--
-- Adds JERIGEN (one jerry can, counted in whole cans) as the last member of
-- the services.unit_type enum, preserving the existing member order.
ALTER TABLE `services`
  MODIFY COLUMN `unit_type` ENUM('KG', 'ITEM', 'COIN', 'SASET', 'LOAD', 'JERIGEN') NOT NULL;
