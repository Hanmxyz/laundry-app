/**
 * PURE promo/price resolution — the unit-testable heart of Wave 6.
 *
 * NO DATABASE, NO HTTP: everything arrives as plain values, so the exact
 * "which price does this line charge, and which promo wins" decision can be
 * tested without a server. The order repository feeds it rows it already read
 * inside its own transaction, so the resolution is consistent with the write.
 *
 * The decision tree for one order line:
 *
 *   1. effective unit price = the branch override, else the catalogue price;
 *   2. among the promos that are ACTIVE and whose windows contain the Jakarta
 *      NOW (date window, day-of-week, time window) and whose target matches
 *      the line (its service CODE for LAYANAN, its category NAME for
 *      KATEGORI), pick the ONE giving the biggest discount — one promo per
 *      line, never stacked;
 *   3. the discount is PERCENTAGE (value% of the line, on the RESOLVED price)
 *      or a rupiah AMOUNT capped at the line subtotal — a promo may never
 *      make a line negative;
 *   4. the line's final subtotal = resolved price - discount. The final
 *      numbers are SNAPSHOTTED on the nota — a promo is never retroactive.
 */
import { jakartaBusinessDate, jakartaMinutesOfDay, windowContains } from '../shared/jakarta';
import { lineSubtotal, toCents, fromCents, compareMoney } from '../shared/money';

/** The minimal promo shape needed to decide a match. */
export interface ResolvablePromo {
  type: 'PERSENTASE' | 'JUMLAH';
  value: string;
  targetType: 'LAYANAN' | 'KATEGORI';
  targetRef: string;
  days: readonly string[];
  /** 'HH:MM' or null (no window). */
  timeStart: string | null;
  timeEnd: string | null;
  /** 'YYYY-MM-DD' or null (no window). */
  dateStart: string | null;
  dateEnd: string | null;
}

/** The minimal service shape needed to decide a line. */
export interface PricedService {
  serviceId: number;
  code: string;
  category: string;
  /** The base catalogue price (a decimal string). */
  basePrice: string;
  /** The branch override when one exists, else null. */
  overridePrice: string | null;
}

export interface ResolvedLinePrice {
  serviceId: number;
  /** The branch override when one exists, else the catalogue price. */
  unitPrice: string;
  /** The line subtotal BEFORE any discount: qty x unitPrice. */
  grossSubtotal: string;
  /** The promo that won, null when no promo matched. */
  promo: { id: number; name: string } | null;
  /** The discount the winning promo gives this line (never negative, never above the gross). */
  discount: string;
  /** grossSubtotal - discount: what the line actually charges. */
  subtotal: string;
}

/** 'HH:MM' -> minutes after midnight. */
function minutesOf(hhmm: string): number {
  const [hour, minute] = hhmm.split(':').map(Number);
  return hour * 60 + minute;
}

/** The Jakarta day-of-week abbreviation for `now`. */
export function jakartaDayOfWeek(now: Date): 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN' {
  const label = new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Jakarta',
    weekday: 'short',
  }).format(now);
  return label.toUpperCase() as 'MON' | 'TUE' | 'WED' | 'THU' | 'FRI' | 'SAT' | 'SUN';
}

/** True when the promo's windows (is_active was checked by the caller) contain `now` in Jakarta. */
export function promoIsActiveAt(promo: ResolvablePromo, now: Date): boolean {
  // Date window (both ends inclusive): only constrained when at least one end
  // is set. A single-sided window is honoured.
  const today = jakartaBusinessDate(now);
  if (promo.dateStart !== null && today < promo.dateStart) return false;
  if (promo.dateEnd !== null && today > promo.dateEnd) return false;

  // Day-of-week: an empty list means every day.
  if (promo.days.length > 0 && !promo.days.includes(jakartaDayOfWeek(now))) return false;

  // Time window: NULL on either end means the whole day. The existing
  // `windowContains` honours midnight-crossing windows (start > end).
  if (promo.timeStart !== null && promo.timeEnd !== null) {
    return windowContains(
      minutesOf(promo.timeStart),
      minutesOf(promo.timeEnd),
      jakartaMinutesOfDay(now)
    );
  }

  return true;
}

/** True when the promo's target is the line's service code or its category name. */
export function promoTargetsService(
  promo: ResolvablePromo,
  service: Pick<PricedService, 'code' | 'category'>
): boolean {
  if (promo.targetType === 'LAYANAN') {
    // utf8mb4_unicode_ci comparisons upstream are case-insensitive; the pure
    // comparison here is case-insensitive too so a promo written 'ck-lipat'
    // matches a service coded 'CK-LIPAT'.
    return promo.targetRef.trim().toUpperCase() === service.code.trim().toUpperCase();
  }
  return promo.targetRef.trim().toLowerCase() === service.category.trim().toLowerCase();
}

/** The discount this promo gives this line (a positive amount string, possibly "0"). */
function promoDiscount(promo: ResolvablePromo, gross: string): string {
  if (promo.type === 'PERSENTASE') {
    // value is a percentage (1-100); the discount is that share of the RESOLVED
    // line price, rounded once to cents.
    const cents = Math.round((toCents(gross) * toCents(promo.value)) / (100 * 100));
    return fromCents(cents);
  }
  // JUMLAH: a fixed rupiah amount, capped at the line — a promo may never
  // make a line negative.
  return compareMoney(promo.value, gross) > 0 ? gross : promo.value;
}

/**
 * Resolve one line: effective price, the winning promo, the final subtotal.
 *
 * `promos` must already be filtered to is_active — the caller read them and
 * this function decides only whether their windows contain `now`.
 */
export function resolveLinePrice(
  service: PricedService,
  qty: string,
  promos: ReadonlyArray<ResolvablePromo & { id: number; name: string }>,
  now: Date
): ResolvedLinePrice {
  const unitPrice = service.overridePrice ?? service.basePrice;
  const gross = lineSubtotal(qty, unitPrice);

  let bestDiscount = 0;
  let winner: { id: number; name: string } | null = null;

  for (const promo of promos) {
    if (!promoIsActiveAt(promo, now)) continue;
    if (!promoTargetsService(promo, service)) continue;

    const cents = toCents(promoDiscount(promo, gross));
    if (cents > bestDiscount) {
      bestDiscount = cents;
      winner = { id: promo.id, name: promo.name };
    }
  }

  const discount = fromCents(bestDiscount);

  return {
    serviceId: service.serviceId,
    unitPrice,
    grossSubtotal: gross,
    promo: winner,
    discount,
    subtotal: fromCents(toCents(gross) - bestDiscount),
  };
}
