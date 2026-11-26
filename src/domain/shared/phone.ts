/**
 * Indonesian phone-number normalisation — a PURE function, no I/O, no Prisma.
 *
 * WHY THIS EXISTS
 *
 * The same customer gets typed in as `0812-3456-7890`, `6281234567890` or
 * `+62 812 3456 7890` depending on who is holding the phone. If the database
 * keeps whatever was typed, the same person becomes three rows and a WhatsApp
 * blast reaches one of them. So every phone that enters the API is normalised
 * to ONE canonical `08xx` form before it is stored, and anything that is not a
 * plausible Indonesian number is refused instead of saved as garbage.
 *
 * THE RULE
 *   1. strip every non-digit (spaces, dashes, dots, parentheses, the leading +);
 *   2. `62…`  -> `0…`   (the country code becomes the national trunk prefix);
 *   3. `8…`   -> `08…`  (a bare mobile number without its trunk zero);
 *   4. the result must match `08` followed by digits, 9-15 digits in total.
 *
 * Returns `null` for anything that does not survive that, so the caller decides
 * how to report it (the zod schema and the usecase both turn `null` into a 400).
 */

/** A plausible Indonesian number has at least 9 and at most 15 digits. */
export const PHONE_MIN_DIGITS = 9;
export const PHONE_MAX_DIGITS = 15;

export function normalizeIndonesianPhone(raw: string): string | null {
  if (typeof raw !== 'string') return null;

  // 1. digits only — this also drops the `+` of `+62812…`.
  const digits = raw.replace(/\D/g, '');
  if (digits === '') return null;

  // 2. +62 / 62 country code -> national trunk prefix.
  let national = digits;
  if (national.startsWith('62')) {
    national = `0${national.slice(2)}`;
  } else if (national.startsWith('8')) {
    // 3. a mobile number typed without its leading zero.
    national = `0${national}`;
  }

  // 4. shape + length. Anything else (a landline fragment, a 5-digit typo, a
  // number that is really a date) is refused rather than stored.
  if (!/^08\d+$/.test(national)) return null;
  if (national.length < PHONE_MIN_DIGITS || national.length > PHONE_MAX_DIGITS) return null;

  return national;
}
