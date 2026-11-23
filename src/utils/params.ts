/**
 * Path-parameter parsing.
 *
 * `:id` segments arrive as strings (Express 5 types them `string | string[]`).
 * Handing a non-numeric value to Prisma produces an opaque validation error, so
 * every handler validates the segment FIRST and fails with a clear 400.
 */
import { ValidationError } from '../config/errors';

export function parseIdParam(raw: string | string[] | undefined, label = 'id'): number {
  // An array can only come from a repeated param, which is never a valid id.
  if (raw === undefined || Array.isArray(raw) || !/^\d+$/.test(raw)) {
    const shown = Array.isArray(raw) ? raw.join(',') : (raw ?? '');
    throw new ValidationError(`Invalid ${label} "${shown}": it must be a positive integer.`);
  }

  const id = Number(raw);
  if (!Number.isSafeInteger(id) || id <= 0) {
    throw new ValidationError(`Invalid ${label} "${raw}": it must be a positive integer.`);
  }

  return id;
}
