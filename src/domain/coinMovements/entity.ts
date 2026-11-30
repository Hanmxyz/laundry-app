/**
 * Coin-movement wire shapes (Wave 5, Android: MutasiKoin).
 *
 * The coin ledger is SIGNED: BELI_SUPPLIER adds to the machine drawer
 * (positive); JUAL / PANEN_COIN_BOX / KOMPENSASI_MESIN_RUSAK remove (negative);
 * KOREKSI_AUDIT is free-signed. The current balance is `SUM(quantity)` over the
 * branch — the ledger is append-only, so the balance is always explainable.
 */

export const COIN_MOVEMENT_TYPES = [
  'JUAL',
  'PANEN_COIN_BOX',
  'KOMPENSASI_MESIN_RUSAK',
  'BELI_SUPPLIER',
  'KOREKSI_AUDIT',
] as const;

export type CoinMovementType = (typeof COIN_MOVEMENT_TYPES)[number];

/** Types a human may record through POST /api/coin-movements. JUAL is system-only. */
export const MANUAL_COIN_MOVEMENT_TYPES = [
  'PANEN_COIN_BOX',
  'KOMPENSASI_MESIN_RUSAK',
  'BELI_SUPPLIER',
  'KOREKSI_AUDIT',
] as const;

export type ManualCoinMovementType = (typeof MANUAL_COIN_MOVEMENT_TYPES)[number];

export interface CoinMovementRecord {
  id: number;
  branchId: number;
  type: CoinMovementType;
  /** Signed delta: positive added to the drawer, negative removed. */
  quantity: number;
  orderId: number | null;
  actorId: number | null;
  note: string | null;
  createdAt: string;
}

export interface CoinMovementListResult {
  items: CoinMovementRecord[];
  total: number;
}

/** GET /api/coin-movements/balance — the signed sum over the whole ledger. */
export interface CoinBalanceView {
  branchId: number;
  balance: number;
}
