/**
 * Zod schemas for the loyalty module (Wave 7).
 *
 * There are only two shapes: the settings read (no payload) and the
 * superadmin-only threshold update. `freeEvery` is a plain integer >= 1 —
 * "one free nota per 0 qualified orders" is a rate that pays out on every
 * nota, and a fractional stamp card is not a thing a shop issues.
 */
import { z } from 'zod';

export const setFreeEverySchema = z
  .object({
    freeEvery: z
      .number({ message: 'freeEvery must be an integer >= 1' })
      .int('freeEvery must be a whole number of orders')
      .min(1, 'freeEvery must be at least 1 — a card that pays out on every nota is a price cut, not loyalty'),
  })
  .strict();

export type SetFreeEveryPayload = z.infer<typeof setFreeEverySchema>;
