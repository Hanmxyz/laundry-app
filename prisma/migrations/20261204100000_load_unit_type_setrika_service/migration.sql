-- 20261204100000_load_unit_type_setrika_service
--
-- PER-SERVICE UNIT CORRECTIONS
--
-- The self-service machine services (CUCI/KERING/CK) are priced per machine
-- LOAD, not per kilogram: the shop owner charges one run of the washer/dryer
-- regardless of weight. `UnitType` gains `LOAD` (an integer machine-run count,
-- like COIN — never fractional). The manual accessory row `SABUN` is a sachet
-- pack and is corrected to SASET. `STRIKA` (ironing only, by weight) joins
-- the FULL_SERVICE catalogue. Wave6 'Wave6 Setrika' rows are test data and
-- are deliberately left alone.

ALTER TABLE services MODIFY COLUMN unit_type ENUM('KG','ITEM','COIN','SASET','LOAD') NOT NULL;

-- Machine runs are counted, not weighed.
UPDATE services SET unit_type = 'LOAD' WHERE code IN ('CUCI','KERING','CK');

-- The manually-created accessory row is a sachet pack.
UPDATE services SET unit_type = 'SASET' WHERE code IN ('SABUN');

-- New catalogue entry: ironing only, by weight.
INSERT INTO services (code, name, unit_type, category, price, description, is_active, tracks_stock, coin_out, created_at, updated_at)
VALUES ('STRIKA', 'Setrika', 'KG', 'FULL_SERVICE', 5000.00, 'Ironing only, by weight', 1, 0, 0, NOW(3), NOW(3));
