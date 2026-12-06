/**
 * The single definition of a valid login username.
 *
 * WHY ONE FUNCTION: the same rule is enforced on employee provisioning, on
 * `POST /api/users`, and on login. Three copies of a regex drift, and the drift
 * shows up as an account that can be created but not logged into.
 *
 * WHY LOWER-CASE: `Budi` and `budi` must be one account, not two rows that
 * differ only in case — MySQL's default collation would not stop that.
 *
 * WHY NO '@': a username that contains '@' would be indistinguishable from an
 * email at the login endpoint, where a single field resolves to either
 * identity. The pattern guarantees the two can never overlap.
 */
import { ValidationError } from '../../config/errors';

const USERNAME_PATTERN = /^[a-z0-9](?:[a-z0-9._-]{1,30}[a-z0-9])$/;

/** Minimum length, exported so zod schemas and error messages agree. */
export const USERNAME_MIN = 3;
export const USERNAME_MAX = 32;

export const USERNAME_RULE =
  'username must be 3-32 characters: lower-case letters, digits, dot, underscore or hyphen, starting and ending with a letter or digit';

/**
 * Normalise a candidate username, or return `null` when it is not usable.
 *
 * Returning `null` (rather than throwing) keeps the caller in charge of the
 * error type: the employee usecase answers 400, a migration script might skip.
 */
export function normalizeUsername(raw: string): string | null {
  const value = raw.trim().toLowerCase();
  if (value.length < USERNAME_MIN || value.length > USERNAME_MAX) return null;
  if (!USERNAME_PATTERN.test(value)) return null;
  return value;
}

/**
 * The same rule, expressed as a 400.
 *
 * Usecases call THIS so a bad username is always the same status and the same
 * message, whether it arrived through the employee door or `POST /api/users`.
 */
export function normalizeUsernameOrThrow(raw: string): string {
  const value = normalizeUsername(raw);
  if (value === null) throw new ValidationError(USERNAME_RULE);
  return value;
}

/** True when the identifier is an email address rather than a username. */
export function looksLikeEmail(identifier: string): boolean {
  return identifier.includes('@');
}
