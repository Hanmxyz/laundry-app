/**
 * Payload validation for orders, payments and the receivables view.
 *
 * Note what is ABSENT from every schema below, because the server derives it and
 * a client that could send it could lie about money:
 *
 *   subtotal, total        computed from the lines and the catalogue prices;
 *   paidAmount, bbAmount   computed from the payment rows;
 *   status                 moves only through the transition endpoint;
 *   code, dailySeq         allocated by the server, per branch, per day;
 *   shiftId                the branch's OPEN shift, never the caller's choice;
 *   branchId               resolved from the session.
 *
 * Money arrives as a string OR a number and is normalised to a 2-decimal string.
 * A number is accepted because a mobile client naturally sends one; it is NOT
 * trusted for arithmetic — the repository does integer-cent math so that a
 * float artifact can never reach a receipt.
 */
import { z } from 'zod';

import { toCents } from '../shared/money';
import { normalizeIndonesianPhone, PHONE_MAX_DIGITS, PHONE_MIN_DIGITS } from '../shared/phone';

/** The branch comes from the session; a payload copy is refused loudly. */
const forbiddenBranchId = z
  .never({
    message:
      'branchId cannot be set from the payload. The branch is resolved from the session: ' +
      'a branch account writes in its own branch, and a central-office account selects one with X-Branch-Id.',
  })
  .optional();

/** Same for the shift: it is whatever shift is OPEN, not whatever was sent. */
const forbiddenShiftId = z
  .never({
    message:
      'shiftId cannot be set from the payload. An order is written into the branch shift that is ' +
      'currently OPEN; open a shift first.',
  })
  .optional();

/**
 * `code` is not part of a nota — but `null` must be ACCEPTED, not refused.
 *
 * The Android app builds the customer form and the nota form from one payload
 * object, so both requests carry `code: null` meaning "I am not supplying a
 * code, you mint it". On the customer route that null triggers auto-generation.
 * Here there is nothing to generate from the client side, but a `.strict()`
 * schema would 400 the whole nota on a key that says nothing — which is exactly
 * how "register this walk-in as a member" appeared broken on the order screen
 * while working on the customer screen.
 *
 * A REAL code is still refused: the member row is minted inside the nota
 * transaction, so a client-chosen code would race the nota and could collide
 * with a row created microseconds earlier.
 */
const nullOnlyCustomerCode = z
  .never({
    message:
      'code cannot be set on a nota. The customer code is minted by the server when becomeMember ' +
      'creates the member row; send null (or omit the key) to mean "no code from me".',
  })
  .nullable()
  .optional();

/**
 * The number to WhatsApp, snapshotted on the nota.
 *
 * Optional, but when present it must be a plausible Indonesian number — the
 * same rule (and the same normaliser) as the customer write side, so a number
 * typed at the counter can never be stored in a form a WhatsApp link cannot use.
 */
const customerPhone = z
  .string()
  .trim()
  .max(32, 'Phone must be at most 32 characters')
  .nullable()
  .optional()
  .refine((value) => value == null || value === '' || normalizeIndonesianPhone(value) !== null, {
    message:
      'Phone must be a plausible Indonesian number: 08xx, 628xx or +628xx, ' +
      `${PHONE_MIN_DIGITS}-${PHONE_MAX_DIGITS} digits after normalisation`,
  });

/**
 * The delivery/pickup address, snapshotted on the nota.
 *
 * Same shape as the customer write side: trimmed, at most 500 characters. It
 * is a header SNAPSHOT like `customerPhone` — frozen on the nota, overridable
 * by the cashier, and NULL when unknown.
 */
const customerAddress = z.string().trim().max(500, 'Address must be at most 500 characters').nullable().optional();

const MONEY_PATTERN = /^\d{1,12}(\.\d{1,2})?$/;
const QTY_PATTERN = /^\d{1,7}(\.\d{1,3})?$/;

/**
 * A non-negative decimal with at most two places, normalised to a string.
 *
 * Rejecting `"10.005"` rather than silently rounding it is deliberate: a third
 * decimal on a rupiah amount is always a bug upstream, and rounding it here
 * would hide the bug in the ledger.
 *
 * EXPORTED so the other money-bearing payloads (the LOAD promo reward) reuse
 * this exact rule instead of growing a second regex that can drift from it.
 */
export const money = z.union([z.string(), z.number()]).transform((value, ctx) => {
  const raw = typeof value === 'number' ? String(value) : value.trim();

  if (!MONEY_PATTERN.test(raw)) {
    ctx.addIssue({
      code: 'custom',
      message: 'must be a non-negative amount with at most 2 decimal places (e.g. "25000" or "25000.50")',
    });
    return z.NEVER;
  }

  return raw;
});

/** A non-negative decimal with at most three places (weights are sold by 0.25 kg). */
const quantity = z.union([z.string(), z.number()]).transform((value, ctx) => {
  const raw = typeof value === 'number' ? String(value) : value.trim();

  if (!QTY_PATTERN.test(raw)) {
    ctx.addIssue({
      code: 'custom',
      message: 'must be a positive quantity with at most 3 decimal places (e.g. 3.5 for 3.5 kg)',
    });
    return z.NEVER;
  }

  if (Number(raw) <= 0) {
    ctx.addIssue({ code: 'custom', message: 'must be greater than zero' });
    return z.NEVER;
  }

  return raw;
});

const isoDateTime = z
  .string()
  .trim()
  .refine((value) => !Number.isNaN(Date.parse(value)), 'must be an ISO-8601 date-time');

/**
 * One line: ALWAYS a service (Wave 5: an ITEM-category service IS the accessory
 * sale — the products table is gone).
 *
 * `unitPrice` is optional and, when present, must MATCH the catalogue. It exists
 * so a stale price list on the device is caught instead of silently overridden.
 */
const orderItemInput = z
  .object({
    serviceId: z.number().int().positive(),
    qty: quantity,
    unitPrice: money.optional(),
    notes: z.string().trim().max(255).optional(),
    /**
     * Pay for THIS line with the money sent in the same request. Default false:
     * the line is paid at pickup like every nota before this feature. A settled
     * line is paid in full — the nota's payments must equal the flagged lines'
     * net amounts exactly, which is checked against the resolved prices inside
     * the transaction, not here.
     */
    settle: z.boolean().optional(),
  })
  .strict();

/**
 * One payment as it arrives with the nota, or later on its own.
 *
 * The METHOD SHAPE is checked here because it is a property of the input: CASH
 * must say how much was handed over, QRIS must not pretend to hand anything
 * back. Whether the amount fits the remaining balance needs the order row, so
 * that check lives in the transaction.
 */
const paymentInput = z
  .object({
    method: z.enum(['CASH', 'QRIS'], {
      message: 'must be CASH or QRIS — "BB" is not a payment method, it is an unpaid remainder',
    }),
    amount: money,
    tenderedAmount: money.optional(),
    reference: z.string().trim().max(100).optional(),
  })
  .strict()
  .superRefine((payment, ctx) => {
    if (payment.method === 'CASH') {
      // Omitted tenderedAmount means the customer handed over exactly `amount`,
      // so there is no change to compute. Sending it is how a client asks for
      // change — the field never has to be a copy of `amount`.
      if (payment.tenderedAmount === undefined) return;

      if (toCents(payment.tenderedAmount) < toCents(payment.amount)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tenderedAmount'],
          message: 'cannot be less than the amount being paid',
        });
      }

      return;
    }

    if (payment.tenderedAmount !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['tenderedAmount'],
        message: 'is CASH-only: a QRIS transfer hands over no cash and produces no change',
      });
    }
  });

/**
 * A pickup promise is a CALENDAR DAY, so the wire value is `YYYY-MM-DD` and
 * nothing else: no timestamp, no timezone suffix, no slashes. The round-trip
 * through `Date` also rejects a day that does not exist (`2026-02-30`), which a
 * shape check alone would happily accept and which MySQL would then roll into
 * March.
 */
const pickupDate = z
  .string()
  .trim()
  .refine(
    (value) => {
      if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
      const parsed = new Date(`${value}T00:00:00.000Z`);
      return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === value;
    },
    { message: 'must be a calendar date in YYYY-MM-DD form (e.g. "2026-12-14")' }
  )
  .optional();

/** The promised time-of-day window; see `PickupSlot` in the Prisma schema. */
const pickupSlot = z.enum(['PAGI', 'SORE', 'MALAM']).optional();

/**
 * The exact clock time promised, `HH:MM` on a 24-hour clock.
 *
 * `9:30` and `15:30:00` are both refused: one wire shape means one parser on the
 * device, and a leading zero is what makes the value sort as text. Seconds are
 * meaningless on a promise printed on paper.
 *
 * Optional, and only legal alongside `pickupDate` + `pickupSlot` — see the
 * `superRefine` on `createOrderSchema`. Omit the key entirely when the shop
 * promised a window but no hour; `null` is not accepted, matching the rest of
 * the pickup triple.
 */
const pickupTime = z
  .string()
  .trim()
  .refine((value) => /^([01]\d|2[0-3]):[0-5]\d$/.test(value), {
    message: 'must be a 24-hour clock time in HH:MM form with a leading zero (e.g. "15:30")',
  })
  .optional();

export const createOrderSchema = z
  .object({
    /**
     * `null` is a first-class value here, not a type error: a walk-in has no
     * customer row, and the Android form sends `customerId: null` rather than
     * dropping the key. The column is nullable and the nota keeps the name and
     * phone snapshot, so null and absent mean the same thing downstream.
     */
    customerId: z.number().int().positive().nullable().optional(),
    /** Required for a walk-in with no customer row; ignored when customerId is set. */
    customerName: z.string().trim().min(1).max(150).optional(),
    /** Snapshot of the number to WhatsApp; for a walk-in it is the only place it can live. */
    customerPhone,
    /**
     * The same header snapshot rule as the phone: the address is frozen on the
     * nota, overridable by the cashier, and NULL when unknown.
     */
    customerAddress,
    /**
     * Jumlah potong pakaian yang akan dicuci — whole pieces of clothing the
     * cashier counted at receipt, 0..999. Absent = 0 (not counted). A header
     * snapshot like customerPhone: lines are service units (KG/SASET), so this
     * number is never derived from the items.
     */
    garmentCount: z.number().int().min(0).max(999).optional(),
    promisedAt: isoDateTime.optional(),
    /**
     * The pickup promise: WHICH DAY the laundry is due back. Sent together with
     * `pickupSlot` or not at all — a date with no window, or a window with no
     * date, is refused by the `superRefine` below. Absent on both means "no
     * schedule agreed", which is what every nota written before this feature
     * has, so omitting the pair stays legal.
     */
    pickupDate,
    /** The promised time-of-day window (PAGI / SORE / MALAM). Paired with `pickupDate`. */
    pickupSlot,
    /**
     * The exact hour promised (HH:MM), printed after the slot on the nota. Legal
     * only when `pickupDate` and `pickupSlot` are both sent.
     */
    pickupTime,
    discount: money.optional(),
    notes: z.string().trim().max(1000).optional(),
    items: z
      .array(orderItemInput)
      .min(1, 'an order needs at least one line')
      .max(50, 'a nota with more than 50 lines is a data-entry mistake'),
    /** Money taken at the counter. Omit (or empty) to leave the nota unpaid. */
    payments: z.array(paymentInput).max(5).optional(),
    /**
     * Wave 7: redeem a loyalty free slot. Requires a customerId, forbids
     * payments (a free nota carries no money by construction), and is
     * RBAC-gated in the usecase — loyalty canUpdate or superadmin.
     */
    useFree: z.boolean().optional(),
    /**
     * Wave 11: the "Daftar sebagai member" checkbox on the order form.
     * With no `customerId` it AUTO-CREATES a member row for the walk-in
     * (name/phone come from the nota) inside the same transaction; with a
     * `customerId` it flips that customer's `isMember` to true.
     */
    becomeMember: z.boolean().optional(),
    code: nullOnlyCustomerCode,
    branchId: forbiddenBranchId,
    shiftId: forbiddenShiftId,
  })
  .strict()
  /**
   * The pickup schedule is ALL-OR-NOTHING.
   *
   * Half a promise is worse than none: a date with no window leaves the customer
   * guessing when the shop closes, and a window with no date is a note the nota
   * cannot print. So either both keys are sent, or neither — and sending neither
   * is legal and means "no schedule agreed", which is exactly what a nota
   * written before this feature carries.
   *
   * `pickupTime` is a REFINEMENT on top of that pair, not a third member of it:
   * the shop routinely promises "sore" without pinning an hour, so the hour is
   * optional even when the date and slot are present. What is never allowed is
   * an hour on its own — `15:30` with no day is not a schedule, and the nota has
   * nothing to print it next to.
   */
  .superRefine((payload, ctx) => {
    const hasDate = payload.pickupDate !== undefined;
    const hasSlot = payload.pickupSlot !== undefined;
    const hasTime = payload.pickupTime !== undefined;

    if (hasDate !== hasSlot) {
      ctx.addIssue({
        code: 'custom',
        path: [hasDate ? 'pickupSlot' : 'pickupDate'],
        message:
          'pickupDate and pickupSlot must be sent together: a pickup date without a time slot ' +
          '(or a slot without a date) is not a schedule. Omit both when no pickup is promised.',
      });
      return;
    }

    if (hasTime && !hasDate) {
      ctx.addIssue({
        code: 'custom',
        path: ['pickupTime'],
        message:
          'pickupTime needs pickupDate and pickupSlot: an hour with no day is not a schedule, ' +
          'and the nota could not print it. Send all three, or drop pickupTime.',
      });
    }
  });

export const createPaymentSchema = z
  .object({
    method: z.enum(['CASH', 'QRIS']),
    amount: money,
    tenderedAmount: money.optional(),
    reference: z.string().trim().max(100).optional(),
    /**
     * The lines this payment settles. Omitted = the money reduces the nota
     * balance, exactly as before this feature. Present = the payment buys those
     * lines and nothing else, so their net amounts must add up to `amount`.
     */
    itemIds: z.array(z.number().int().positive()).min(1).max(50).optional(),
  })
  .strict()
  .superRefine((payment, ctx) => {
    if (payment.method === 'CASH') {
      // Omitted tenderedAmount means the customer handed over exactly `amount`,
      // so there is no change to compute. Sending it is how a client asks for
      // change — the field never has to be a copy of `amount`.
      if (payment.tenderedAmount === undefined) return;

      if (toCents(payment.tenderedAmount) < toCents(payment.amount)) {
        ctx.addIssue({
          code: 'custom',
          path: ['tenderedAmount'],
          message: 'cannot be less than the amount being paid',
        });
      }

      return;
    }

    if (payment.tenderedAmount !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['tenderedAmount'],
        message: 'is CASH-only: a QRIS transfer hands over no cash and produces no change',
      });
    }
  });

export const orderStatusSchema = z
  .object({
    status: z.enum(['PROCESSING', 'DONE', 'PICKED_UP', 'CANCELLED'], {
      message:
        'must be one of PROCESSING, DONE, PICKED_UP or CANCELLED — RECEIVED is where an order starts',
    }),
    note: z.string().trim().max(255).optional(),
  })
  .strict();

export type CreateOrderPayload = z.infer<typeof createOrderSchema>;
export type CreatePaymentPayload = z.infer<typeof createPaymentSchema>;
export type OrderStatusPayload = z.infer<typeof orderStatusSchema>;
