/**
 * The units lookup seed catalogue.
 *
 * Lives here rather than inline in `src/seed.ts` so a test can assert it covers
 * the whole `UnitType` enum without importing the seeder (that file runs `main()`
 * on import).
 *
 * WHY THE COVERAGE MATTERS: `services.unit_type` is stored as the `UnitType`
 * enum, with no foreign key to `units`. The lookup is a label list, not a
 * constraint, so an enum value with no matching row fails silently — nothing
 * rejects it, the label is just missing from `GET /api/units`. That is exactly
 * how LOAD, SASET, ITEM and COIN ended up with no label while services used
 * them every day.
 */
export interface UnitCatalogEntry {
  code: string;
  name: string;
}

export const UNIT_CATALOG: UnitCatalogEntry[] = [
  { code: 'KG', name: 'Kilogram' },
  { code: 'PCS', name: 'Pieces' },
  { code: 'METER', name: 'Meter' },
  { code: 'JERIGEN', name: 'Jerrycan' },
  { code: 'LOAD', name: 'Load' },
  { code: 'SASET', name: 'Sachet' },
  { code: 'ITEM', name: 'Item' },
  { code: 'COIN', name: 'Coin' },
];
