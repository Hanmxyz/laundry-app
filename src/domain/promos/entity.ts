/**
 * Promo wire shapes and repository inputs (Android: Promo).
 */

import { PromoListResult } from './wire';

export type PromoType = 'PERSENTASE' | 'JUMLAH';
export type PromoTargetType = 'LAYANAN' | 'KATEGORI';
export type PromoStatus = 'ACTIVE' | 'INACTIVE';

export const PROMO_DAYS: readonly string[] = [
  'MON',
  'TUE',
  'WED',
  'THU',
  'FRI',
  'SAT',
  'SUN',
] as const;

export { PromoListResult };

export interface PromoRecord {
  id: number;
  name: string;
  type: PromoType;
  /** Decimal string on the wire, always. */
  value: string;
  targetType: PromoTargetType;
  targetRef: string;
  /** Parsed from the JSON column; empty = every day. */
  days: string[];
  timeStart: string | null;
  timeEnd: string | null;
  dateStart: string | null;
  dateEnd: string | null;
  isActive: boolean;
}

export interface CreatePromoInput {
  name: string;
  type: PromoType;
  value: string;
  targetType: PromoTargetType;
  targetRef: string;
  days: string[];
  timeStart: string | null;
  timeEnd: string | null;
  dateStart: string | null;
  dateEnd: string | null;
  isActive: boolean;
}

export interface UpdatePromoInput {
  name?: string;
  type?: PromoType;
  value?: string;
  targetType?: PromoTargetType;
  targetRef?: string;
  days?: string[];
  timeStart?: string | null;
  timeEnd?: string | null;
  dateStart?: string | null;
  dateEnd?: string | null;
  isActive?: boolean;
}
