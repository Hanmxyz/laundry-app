/**
 * Promo wire shapes (Android: Promo).
 */

import { PromoTargetType, PromoType } from './entity';

export interface PromoView {
  id: number;
  name: string;
  type: PromoType;
  value: string;
  targetType: PromoTargetType;
  targetRef: string;
  /** JSON-parsed array of 'MON'...'SUN'; empty = every day. */
  days: string[];
  timeStart: string | null;
  timeEnd: string | null;
  dateStart: string | null;
  dateEnd: string | null;
  isActive: boolean;
}

export interface PromoListResult {
  items: PromoView[];
  total: number;
}
