/**
 * The units lookup must cover the whole `UnitType` enum.
 *
 * WHY THIS TEST EXISTS: `services.unit_type` is the enum, with no foreign key to
 * `units`. So an enum value with no lookup row is not a constraint violation —
 * it is silence. That is how LOAD, SASET, ITEM and COIN ended up with no label
 * while the catalogue sold services in those units every day: the seed list had
 * drifted from the enum and nothing failed.
 *
 * No database here: this is a pure comparison of two static lists, so it stays
 * fast and cannot flake on shared dev-DB state.
 */
import { describe, expect, it } from 'vitest';
import { SERVICE_UNIT_TYPES } from '../domain/services/entity';
import { UNIT_CATALOG } from '../domain/units/catalog';

describe('units catalogue', () => {
  it('has a lookup row for every service unit type', () => {
    const codes = UNIT_CATALOG.map((unit) => unit.code);
    const missing = SERVICE_UNIT_TYPES.filter((unitType) => !codes.includes(unitType));

    expect(missing, `UnitType values with no row in the units lookup: ${missing.join(', ')}`)
      .toEqual([]);
  });

  it('has no duplicate codes and no empty labels', () => {
    const codes = UNIT_CATALOG.map((unit) => unit.code);

    expect(new Set(codes).size).toBe(codes.length);
    for (const unit of UNIT_CATALOG) {
      expect(unit.name.trim(), `unit ${unit.code} has an empty name`).not.toBe('');
    }
  });
});
