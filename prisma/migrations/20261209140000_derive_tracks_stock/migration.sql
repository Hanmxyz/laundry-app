-- Derived tracks_stock — one source of truth (hanz, 2026-12-09).
--
-- `services.tracks_stock` and `services.category` described the SAME fact:
-- only a category-ITEM service (soap/softener shelf goods) has a shelf to
-- count. But tracks_stock was an OPTIONAL client-supplied flag on create
-- (`tracksStock: z.boolean().optional()`, written as `?? false`), so an ITEM
-- row created without the flag was born silently untracked — it never showed
-- up in a stock list, could not be restocked, and a sale never moved its
-- shelf. Two sources of truth for one fact is how that bug happened.
--
-- The API now DERIVES the flag from the category on every write
-- (deriveTracksStock in src/domain/services/usecase.ts): category ITEM is
-- ALWAYS tracked, every other category is NEVER tracked. A client that still
-- sends `tracksStock` gets a 400.
--
-- This migration normalizes the EXISTING rows so the column finally matches
-- the category it should always have been derived from. No DDL: the column
-- stays (readers like branch-stocks lists and the expense paths still key on
-- it), only its values are corrected.
--
-- No enum change is involved: StockMovementType already carries OPENING
-- (used by the new initialStock-on-create seed), and MySQL ENUMs are ordinal
-- anyway — if one ever had to be extended, values are APPENDED, never
-- reordered.

-- 1) Every ITEM row becomes tracked, whatever the flag said before.
UPDATE services SET tracks_stock = 1 WHERE category = 'ITEM';

-- 2) Every non-ITEM row becomes untracked, whatever the flag said before.
UPDATE services SET tracks_stock = 0 WHERE category <> 'ITEM';
