/**
 * Zod schemas for the customer WRITE side.
 *
 * THE `branchId` RULE — read this before "fixing" the odd-looking `z.never()`:
 *
 *   A customer belongs to a branch, and that branch is resolved from the
 *   SESSION: a BRANCH-scoped user is pinned to its own branch, and a
 *   central-office (`scope_type = ALL`) user targets whichever branch it
 *   selected with `X-Branch-Id`. If a payload could carry `branchId`, a branch
 *   administrator could write a row straight into ANOTHER branch's customer
 *   list — a cross-tenant WRITE, which is worse than a cross-tenant read
 *   because the damage is persistent. The key is therefore refused outright
 *   rather than silently ignored: a silently ignored tenant key is how an
 *   operator ends up believing a row was filed somewhere it never went.
 *
 *   `z.never().optional()` is used INSTEAD OF a `.refine()` on purpose: the
 *   client sends `undefined` for an untouched optional field, and a refine
 *   (`value.branchId === undefined`) would reject the key's mere presence in
 *   some JSON bodies. `never().optional()` accepts only the ABSENT/undefined
 *   case and fails with a clear message for any real value.
 *
 * Phone: optional, but when present it must be a plausible Indonesian number.
 * The pure normaliser lives in `src/domain/shared/phone.ts` and is reused here
 * so the schema and the usecase cannot disagree about what "plausible" means.
 */
import { z } from 'zod';
import { normalizeIndonesianPhone, PHONE_MAX_DIGITS, PHONE_MIN_DIGITS } from '../shared/phone';

const customerCode = z
  .string()
  .trim()
  .min(1, 'Customer code is required')
  .max(32, 'Customer code must be at most 32 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]*$/,
    'Customer code may only contain letters, digits and dashes, and must start with a letter or digit'
  );

const customerName = z.string().trim().min(1, 'Customer name is required').max(120);

/** See the file header: `undefined`/null/'' are fine, a real number is refused. */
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

const customerAddress = z.string().trim().max(500).nullable().optional();
const customerNotes = z.string().trim().max(1000).nullable().optional();

/** Any real `branchId` value is refused; `undefined` (absent) is fine. */
const forbiddenBranchId = z
  .never({
    message:
      'branchId cannot be set from the payload. The branch is resolved from the session: ' +
      'a branch account writes into its own branch, and a central-office account selects one with X-Branch-Id.',
  })
  .optional();

export const createCustomerSchema = z.object({
  /**
   * Optional on CREATE: when omitted — or sent as `null` — the server generates
   * the next free `CUST-<NNN>` for the branch. `null` is accepted on purpose:
   * the Android register form shares one payload builder with the order form
   * and sends `code: null` to mean "no code from me", exactly as it already
   * does for `phone`, `address` and `notes`. An explicit code is still honoured
   * and validated as before (min 1, letters/digits/dashes, stored upper-case,
   * 409 on a per-branch duplicate) — only the ABSENT/NULL case triggers
   * auto-generation; an empty/whitespace string stays a 400.
   */
  code: customerCode.nullable().optional(),
  name: customerName,
  phone: customerPhone,
  address: customerAddress,
  notes: customerNotes,
  /** Wave 11: member of the loyalty punch-card. Default false. */
  isMember: z.boolean().optional(),
  branchId: forbiddenBranchId,
});

/** Update payload: every field optional, at least one key required. */
export const updateCustomerSchema = z
  .object({
    /** `null` means "leave the code alone", matching the create form. */
    code: customerCode.nullable().optional(),
    name: customerName.optional(),
    phone: customerPhone,
    address: customerAddress,
    notes: customerNotes,
    /** Wave 11: flip the member flag (loyalty accrual). */
    isMember: z.boolean().optional(),
    branchId: forbiddenBranchId,
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  });

/** The ONLY retirement path — there is no DELETE route in this family. */
export const customerStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

export type CreateCustomerPayload = z.infer<typeof createCustomerSchema>;
export type UpdateCustomerPayload = z.infer<typeof updateCustomerSchema>;
export type CustomerStatusPayload = z.infer<typeof customerStatusSchema>;
