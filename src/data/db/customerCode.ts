/**
 * The ONE place that mints a server-side customer code.
 *
 * Two flows mint a code and both must agree on the answer:
 *
 *   1. `POST /api/customers` with `code` omitted (or `null`) — the register form.
 *   2. `POST /api/orders { becomeMember: true }` on a walk-in — the kasir form.
 *
 * They used to carry two separate copies of the same "scan the highest CUST-*
 * code" walk. The copies drifted: both collapsed to `CUST-001` on a branch that
 * held an operator-typed code like `CUST-B19B92D1`, and a branch in that state
 * could never register another customer — every attempt collided on the unique
 * `(branch_id, code)` and retried into the same wall. Fixing one copy would have
 * left the other broken, so the allocator lives here and both flows call it.
 *
 * WHY THE MAX IS COMPUTED IN SQL, NOT BY SCANNING A PAGE OF CODES:
 *
 * `code` is a string, so the database sorts it LEXICALLY. `CUST-B19B92D1` sorts
 * ahead of `CUST-011`, and an operator may type any number of such codes. A
 * `findMany({ orderBy: { code: 'desc' }, take: 50 })` walk therefore stops
 * seeing the numeric series as soon as 50 non-numeric codes exist in the branch,
 * silently restarts the counter at `CUST-001`, and deadlocks the branch exactly
 * as before — just at a larger number. `MAX(CAST(... AS UNSIGNED))` filtered to
 * the numeric shape answers the real question in one row and cannot be blinded
 * by how many explicit codes the branch happens to hold.
 *
 * The allocator is NOT a reservation: two devices can read the same MAX. Callers
 * retry on the unique violation (P2002) and call this again for the next number.
 */

/** Codes are unique per branch, so the sequence is per branch too. */
export const CUSTOMER_CODE_PREFIX = 'CUST-';

/** `CUST-0007` -> 7; anything not matching the numeric series is ignored. */
const NUMERIC_CODE = /^CUST-[0-9]+$/;

/** How many times a caller should re-read the MAX before giving up. */
export const CUSTOMER_CODE_ATTEMPTS = 5;

/**
 * The slice of Prisma the allocator needs: the root client and a transaction
 * client both satisfy it, so a caller inside `$transaction` passes `tx` and a
 * caller outside passes `prisma`.
 */
interface RawExecutor {
  $queryRaw<T = unknown>(query: TemplateStringsArray, ...values: unknown[]): Promise<T>;
}

/** True when a code belongs to the generated `CUST-<digits>` series. */
export function isNumericCustomerCode(code: string): boolean {
  return NUMERIC_CODE.test(code);
}

/**
 * Render the code that follows `lastSeq`. Zero-padded to three digits for the
 * common case; past 999 the number simply grows (`CUST-1000`) rather than
 * wrapping or truncating.
 */
export function formatCustomerCode(lastSeq: number): string {
  const safe = Number.isFinite(lastSeq) && lastSeq > 0 ? Math.floor(lastSeq) : 0;
  return `${CUSTOMER_CODE_PREFIX}${String(safe + 1).padStart(3, '0')}`;
}

/**
 * Highest numeric suffix currently in the branch, or 0 when the branch holds no
 * generated code yet. Explicit codes (`CUST-B19B92D1`) are excluded by the SQL
 * filter, so they can neither raise nor reset the counter.
 */
export async function highestCustomerCodeSeq(db: RawExecutor, branchId: number): Promise<number> {
  // `SUBSTRING(code, 6)` is 1-indexed and `CUST-` is five characters, so
  // position 6 is the first digit. The REGEXP filter is what keeps a
  // non-numeric code out of the CAST: MySQL would read `CAST('B19B92D1' AS
  // UNSIGNED)` as 0, which is the very collapse this module exists to prevent.
  const rows = await db.$queryRaw<Array<{ max_seq: bigint | number | null }>>`
    SELECT MAX(CAST(SUBSTRING(code, 6) AS UNSIGNED)) AS max_seq
    FROM customers
    WHERE branch_id = ${branchId}
      AND code REGEXP '^CUST-[0-9]+$'
  `;

  // A BIGINT UNSIGNED comes back as BigInt from the driver, and an empty branch
  // comes back as null. Number() handles both; neither is allowed to become NaN.
  const raw = rows[0]?.max_seq ?? null;
  if (raw === null) return 0;
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

/** The next free `CUST-<NNN>` for this branch. Not reserved — see the header. */
export async function nextCustomerCode(db: RawExecutor, branchId: number): Promise<string> {
  return formatCustomerCode(await highestCustomerCodeSeq(db, branchId));
}
