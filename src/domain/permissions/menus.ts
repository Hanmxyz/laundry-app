/**
 * Canonical permission-key registry — the single source of truth for the menu
 * keys this API guards.
 *
 * WHY THIS FILE EXISTS
 *
 * Every authorization decision in this API is `checkPermission(menu, action)`,
 * where `menu` is one of the keys below. The key is looked up in
 * `role_menu_grants` for the caller's role. That lookup has only two possible
 * failure modes, and they look identical to a user but are very different to a
 * developer:
 *
 *   - the role genuinely has no grant   -> a correct, intentional 403;
 *   - the key is a TYPO                 -> a 403 that will never go away no
 *                                          matter how the RBAC screen is
 *                                          configured.
 *
 * The second failure mode is invisible and expensive: the sibling travel-api
 * project shipped exactly that defect — the back end guarded on camelCase keys
 * while the seed data and admin UI wrote kebab-case, so 51 of 114 grant rows
 * could never match and eight route families 403'd for fully-granted admins.
 * Nothing rejected an unknown key, so no one noticed at the boundary.
 *
 * This registry fixes that class of bug at the boundary:
 *
 *   1. one list, imported everywhere (guards, seeders, RBAC screens, audits);
 *   2. `MenuKey` is a union derived FROM the list, so a stale literal is a
 *      COMPILE error at the call site;
 *   3. `isMenuKey()` narrows a runtime string, so a dynamically supplied key
 *      (a router param, a seeder row, an admin payload) becomes a LOUD
 *      ForbiddenError that names the offending key — never a silent 403.
 *
 * A key is added here when something actually guards on it. This list documents
 * what IS enforced, not what is planned.
 */

/** Permission keys enforced by `checkPermission(menu, action)`. */
export const MENU_KEYS = [
  // Tenancy + identity
  'branches',
  'users',
  'roles',
  // Master data
  'customers',
  'services',
  'employees',
  'units',
  'categories',
  // Wave 6 — prices + promos (Android: Promo, HargaOutlet, RiwayatHarga)
  'promos',
  'branchPrices',
  'priceHistories',
  // Wave 7 — loyalty free transactions (Android: nota gratis member)
  'loyalty',
  // Wave 13 — LOAD promo (Android: promo load gratis, member only)
  'loadPromo',
  // Branch operations
  'orders',
  'payments',
  'receivables',
  'shiftTemplates',
  'branchStock',
  'stockMovements',
  'expenses',
  // The branch-owner restock grant: `expenses` alone must never move stock, so a
  // RESTOCK expense (and its reversal) requires this key on top of it.
  'branchExpenses',
  'voidRequests',
  'shiftClosures',
  'coinMovements',
  // Central office monitoring
  'reports',
  'monitor',
  'settings',
] as const;

/** A key that exists in the registry — the only keys `checkPermission` accepts. */
export type MenuKey = (typeof MENU_KEYS)[number];

const MENU_KEY_SET: ReadonlySet<string> = new Set<string>(MENU_KEYS);

/**
 * Narrow an arbitrary string to a known MenuKey.
 *
 * Used by the permission guard so an unknown key produces an error that names
 * it. Returning `false` here must never be treated as "no access" — it means
 * "this key does not exist", which is a deployment bug, not an authorization
 * outcome.
 */
export function isMenuKey(value: string): value is MenuKey {
  return MENU_KEY_SET.has(value);
}

/**
 * Return the subset of `keys` that are NOT known menu keys.
 * An empty array means every supplied key is valid. Used by audits/seeders.
 */
export function findUnknownMenuKeys(keys: readonly string[]): string[] {
  return keys.filter((k) => !isMenuKey(k));
}
