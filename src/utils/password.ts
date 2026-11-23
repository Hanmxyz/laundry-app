/**
 * Password helpers shared by the branch-provisioning and user-management writes.
 *
 * A temporary password is only ever GENERATED here, hashed, and handed back to
 * the caller exactly once (the HTTP response). It is never logged and never
 * stored in plaintext: the database only ever sees the bcrypt hash.
 */
import { randomBytes } from 'crypto';
import bcrypt from 'bcrypt';

/** Cost used for every stored password hash. */
export const BCRYPT_ROUNDS = 10;

export function hashPassword(plain: string): Promise<string> {
  return bcrypt.hash(plain, BCRYPT_ROUNDS);
}

/**
 * 18 random bytes -> 24 base64url characters (no padding, URL-safe).
 * Deliberately longer than the 12-character floor: this value is typed by a
 * human once and then changed.
 */
export function generateTemporaryPassword(): string {
  return randomBytes(18).toString('base64url');
}
