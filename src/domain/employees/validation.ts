/**
 * Zod schemas for the employee WRITE side.
 *
 * Same `branchId` rule as customers: the tenant key is REFUSED in the payload
 * (`z.never().optional()`) because accepting it would let a branch admin file a
 * person into another branch's payroll — a persistent cross-tenant write.
 *
 * `joinedAt` is optional but, when present, must fall inside a window: a hire
 * date is a PLAN, so a date up to 180 days ahead is accepted (onboarding before
 * the first shift is normal), while a date older than 2000-01-01 or further out
 * than 180 days is a typo (usually the year) and is refused — a future date
 * silently corrupts every tenure/seniority report built on this column.
 */
import { z } from 'zod';
import { normalizeIndonesianPhone, PHONE_MAX_DIGITS, PHONE_MIN_DIGITS } from '../shared/phone';
import { USERNAME_MAX, USERNAME_MIN, USERNAME_RULE } from '../shared/username';
import { joinedAtMaxTime, joinedAtMinTime, startOfUtcDay } from './joinedAt';

const employeeCode = z
  .string()
  .trim()
  .min(1, 'Employee code is required')
  .max(32, 'Employee code must be at most 32 characters')
  .regex(
    /^[A-Za-z0-9][A-Za-z0-9-]*$/,
    'Employee code may only contain letters, digits and dashes, and must start with a letter or digit'
  );

const employeeName = z.string().trim().min(1, 'Employee name is required').max(120);

const employeePhone = z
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

const employeeAddress = z.string().trim().max(500).nullable().optional();
const employeePosition = z.string().trim().max(64).nullable().optional();

/**
 * A hire date in the future is a PLAN, not a typo.
 *
 * Onboarding someone before their first shift is routine: a cashier is entered
 * into the system the week they sign, and their `joinedAt` is the day they
 * actually start. So the rule is a WINDOW, not a ceiling at today —
 * `[2000-01-01, today + 180 days]`, compared at UTC day precision because the
 * column is a DATE. Outside that window the value is a data-entry error (usually
 * the year) and is refused, because an implausible hire date silently corrupts
 * every tenure/seniority report built on this column.
 *
 * The window itself lives in `./joinedAt` so this schema and the usecase cannot
 * drift apart.
 */
const employeeJoinedAt = z
  .coerce
  .date()
  .nullable()
  .optional()
  .refine((value) => value == null || !Number.isNaN(value.getTime()), {
    message: 'joinedAt must be a valid date',
  })
  // An unparseable date already failed above; it is allowed through the two
  // boundary refines so the caller sees exactly ONE message, not three.
  .refine(
    (value) =>
      value == null ||
      Number.isNaN(value.getTime()) ||
      startOfUtcDay(value) <= joinedAtMaxTime(),
    { message: 'joinedAt cannot be more than 180 days in the future' }
  )
  .refine(
    (value) =>
      value == null ||
      Number.isNaN(value.getTime()) ||
      startOfUtcDay(value) >= joinedAtMinTime(),
    { message: 'joinedAt cannot be before 2000-01-01' }
  );

/** Any real `branchId` value is refused; `undefined` (absent) is fine. */
const forbiddenBranchId = z
  .never({
    message:
      'branchId cannot be set from the payload. The branch is resolved from the session: ' +
      'a branch account writes into its own branch, and a central-office account selects one with X-Branch-Id.',
  })
  .optional();

/**
 * The OPTIONAL login account created alongside the employee.
 *
 * `branchId` is refused here too (`z.never().optional()`, the same technique as
 * the employee half): the account INHERITS the employee's branch, which came
 * from the session. A nested tenant key would be a second way into the same
 * cross-tenant write the outer schema already closes.
 *
 * `roleId` is optional — when absent the usecase resolves the seeder-owned
 * `KASIR` role by name, so a caller that just wants "a cashier login" does not
 * have to hardcode a role id that may differ per installation.
 */
const employeeAccount = z.object({
  /**
   * The login identity. `email` is deliberately ABSENT: the account is created
   * with a username only, and accepting an email here would let one account be
   * addressed two ways — the exact ambiguity `users.username` exists to remove.
   * A client that still sends `email` gets a 400 naming this field.
   */
  username: z
    .string()
    .trim()
    .min(USERNAME_MIN, USERNAME_RULE)
    .max(USERNAME_MAX, USERNAME_RULE)
    .regex(/^[a-z0-9](?:[a-z0-9._-]{1,30}[a-z0-9])$/i, USERNAME_RULE),
  password: z.string().min(8, 'Password must be at least 8 characters').max(72).optional(),
  roleId: z.number().int().positive('roleId must be a positive integer').optional(),
  branchId: forbiddenBranchId,
  /**
   * STRICT on purpose: `email` is not merely unused here, it is REFUSED. Zod
   * strips unknown keys by default, and a silently dropped `email` would answer
   * 201 while the client believes it stored an address — the account then has
   * none, and the operator finds out at the login screen.
   */
}).strict();

export const createEmployeeSchema = z.object({
  code: employeeCode,
  name: employeeName,
  phone: employeePhone,
  address: employeeAddress,
  position: employeePosition,
  joinedAt: employeeJoinedAt,
  /** Opt-in: present -> employee AND login account, in one transaction. */
  account: employeeAccount.optional(),
  branchId: forbiddenBranchId,
});

export const updateEmployeeSchema = z
  .object({
    code: employeeCode.optional(),
    name: employeeName.optional(),
    phone: employeePhone,
    address: employeeAddress,
    position: employeePosition,
    joinedAt: employeeJoinedAt,
    branchId: forbiddenBranchId,
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'At least one field must be supplied',
  });

export const employeeStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

/**
 * PUT /api/employees/:id/password — administrative reset for the linked login.
 *
 * An empty body is legal and is the normal case: the server generates a
 * temporary password and returns it exactly once. Supplying one means the
 * operator already chose it, so nothing is echoed back.
 */
export const resetEmployeePasswordSchema = z.object({
  password: z.string().min(8, 'Password must be at least 8 characters').max(72).optional(),
});

export type CreateEmployeePayload = z.infer<typeof createEmployeeSchema>;
export type UpdateEmployeePayload = z.infer<typeof updateEmployeeSchema>;
export type EmployeeStatusPayload = z.infer<typeof employeeStatusSchema>;
export type ResetEmployeePasswordPayload = z.infer<typeof resetEmployeePasswordSchema>;
