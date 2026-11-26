/**
 * Zod schemas for the employee WRITE side.
 *
 * Same `branchId` rule as customers: the tenant key is REFUSED in the payload
 * (`z.never().optional()`) because accepting it would let a branch admin file a
 * person into another branch's payroll — a persistent cross-tenant write.
 *
 * `joinedAt` is optional but, when present, must not be in the future: a hire
 * date that has not happened yet is a typo (usually the year), and a future date
 * silently corrupts every tenure/seniority report built on this column.
 */
import { z } from 'zod';
import { normalizeIndonesianPhone, PHONE_MAX_DIGITS, PHONE_MIN_DIGITS } from '../shared/phone';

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

/** A hire date in the future is a typo, never a plan. Compared at day precision. */
const employeeJoinedAt = z
  .coerce
  .date()
  .nullable()
  .optional()
  .refine((value) => value == null || value.getTime() <= Date.now(), {
    message: 'joinedAt cannot be in the future',
  });

/** Any real `branchId` value is refused; `undefined` (absent) is fine. */
const forbiddenBranchId = z
  .never({
    message:
      'branchId cannot be set from the payload. The branch is resolved from the session: ' +
      'a branch account writes into its own branch, and a central-office account selects one with X-Branch-Id.',
  })
  .optional();

export const createEmployeeSchema = z.object({
  code: employeeCode,
  name: employeeName,
  phone: employeePhone,
  address: employeeAddress,
  position: employeePosition,
  joinedAt: employeeJoinedAt,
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

/** The ONLY retirement path — there is no DELETE route in this family. */
export const employeeStatusSchema = z.object({
  status: z.enum(['ACTIVE', 'INACTIVE']),
});

export type CreateEmployeePayload = z.infer<typeof createEmployeeSchema>;
export type UpdateEmployeePayload = z.infer<typeof updateEmployeeSchema>;
export type EmployeeStatusPayload = z.infer<typeof employeeStatusSchema>;
