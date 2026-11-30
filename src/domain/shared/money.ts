/**
 * Integer-cent money arithmetic.
 *
 * WHY THIS FILE EXISTS
 *
 * Every amount in this API is a DECIMAL(14,2) and every amount on the wire is a
 * string. The moment a subtotal is computed with `parseFloat(a) * parseFloat(b)`
 * the result is a binary float, and 2.5 kg at 7,000 becomes 17500.000000000002.
 * That value is then written into a column whose CHECK constraint demands
 * `subtotal = ROUND(qty * unit_price, 2)`, so the database rejects it — or worse,
 * it is rounded somewhere else and the receipt disagrees with the ledger by a
 * rupiah.
 *
 * So: quantities are converted to integer THOUSANDTHS (DECIMAL(10,3)) and money
 * to integer CENTS (DECIMAL(14,2)), the multiplication happens on integers, and
 * the result is rounded once, at the end, half away from zero — which is what
 * MySQL's ROUND() does for positive amounts.
 *
 * `Number` is safe here because the ceilings are far below 2^53: 1e12 rupiah is
 * 1e14 cents, and 1e7 kg is 1e10 thousandths.
 */

/** `"25000.5"` -> `2500050`. Parsed by string split, never by float. */
export function toCents(amount: string): number {
  const trimmed = amount.trim();
  const negative = trimmed.startsWith('-');
  const digits = negative ? trimmed.slice(1) : trimmed;
  const [whole, fraction = ''] = digits.split('.');

  const cents = Number(whole || '0') * 100 + Number(`${fraction}00`.slice(0, 2));
  return negative ? -cents : cents;
}

/** `2500050` -> `"25000.50"`. */
export function fromCents(cents: number): string {
  const negative = cents < 0;
  const absolute = Math.abs(Math.round(cents));
  const whole = Math.floor(absolute / 100);
  const fraction = String(absolute % 100).padStart(2, '0');
  return `${negative ? '-' : ''}${whole}.${fraction}`;
}

/** `"2.5"` -> `2500` (thousandths), matching DECIMAL(10,3). */
export function toThousandths(quantity: string): number {
  const trimmed = quantity.trim();
  const [whole, fraction = ''] = trimmed.split('.');
  return Number(whole || '0') * 1000 + Number(`${fraction}000`.slice(0, 3));
}

/**
 * `qty x unitPrice` rounded to cents — the exact arithmetic the database CHECK
 * re-verifies, so a mismatch is impossible rather than merely unlikely.
 */
export function lineSubtotal(quantity: string, unitPrice: string): string {
  const thousandths = toThousandths(quantity);
  const priceCents = toCents(unitPrice);
  return fromCents(Math.round((thousandths * priceCents) / 1000));
}

/** Sum of decimal strings, exact. */
export function sumMoney(amounts: readonly string[]): string {
  return fromCents(amounts.reduce((total, amount) => total + toCents(amount), 0));
}

/** `a - b`, exact. Never negative-clamped: a caller that needs a floor checks first. */
export function subtractMoney(a: string, b: string): string {
  return fromCents(toCents(a) - toCents(b));
}

export function compareMoney(a: string, b: string): number {
  const left = toCents(a);
  const right = toCents(b);
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

export function isZeroMoney(amount: string): boolean {
  return toCents(amount) === 0;
}

/** True when the string parses as a plain non-negative amount. */
export function isMoneyString(value: string): boolean {
  return /^\d{1,12}(\.\d{1,2})?$/.test(value);
}
