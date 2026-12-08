/**
 * Transaction DASHBOARD (Android: "Data Transaksi") — the owner's morning
 * glance: how much money came in, how much went out, what is still owed, and
 * which shift earned it.
 *
 * ONE response, ONE request. The screen draws a summary card, a per-shift
 * legend, a stacked bar chart and the newest notas; splitting that into four
 * endpoints would make the screen render in four inconsistent states (the
 * summary from 09:00 and the nota list from 09:04 disagree the moment a cashier
 * writes a nota), so every number below is derived from the SAME read.
 *
 * SEMANTICS, fixed by the product and not negotiable here:
 *   - A nota is VOIDED when orders.voided_at is set or its status is CANCELLED.
 *     A voided nota contributes to NOTHING: not to a money column, not to a
 *     chart bar, not to a shift legend total. The money left the drawer when
 *     the void was approved, so counting it would overstate the day.
 *   - The ONE exception is the nota list: a caller that asks for it with
 *     `includeVoided` gets the voided rows listed (flagged `voided: true`) so
 *     the screen can show a cancelled nota. The flag never moves a figure —
 *     every money column, chart bar and legend total stays byte-identical to
 *     the same request with the flag off.
 *   - cash / qris = payments actually RECEIVED, by method. This is cash flow.
 *   - billed = orders.total, the revenue INVOICED, including what has not been
 *     paid yet. `billed = cash + qris + receivable` is an invariant of the data
 *     model (a nota's total is settled by its payments plus its piutang), and
 *     the unit test asserts it — a drifting billed figure means the ledger is
 *     inconsistent, not that the formula needs a fudge factor.
 *   - receivable = orders.bb_amount, the piutang, counted only when positive.
 *   - netProfit = cash + qris - expenses. Cash basis, not accrual: the owner
 *     wants the drawer, not an accounting opinion.
 *
 * This file is PURE: no Prisma import, no clock, no I/O. Everything that
 * decides a number — bucketing, labelling, summing, ordering, truncation —
 * lives here so it can be unit-tested without a database. The repository's only
 * job is to load rows and hand them over.
 *
 * Money is a STRING on the wire, accumulated in integer cents (see
 * ../shared/money). A DECIMAL through a JS float is how 25000 becomes
 * 2499999.9999999996 and a chart label reads Rp 24.999,99.
 */
import { fromCents, toCents } from '../shared/money';
import { hhmmToMinutes } from '../shared/jakarta';
import { optionalReadBranchId, WriteScope } from '../shared/tenant';
import { NotFoundError } from '../../config/errors';

/** One payment of a nota, as loaded from `payments`. */
export interface TransactionDashboardPaymentInput {
  method: string;
  amount: string;
}

/** One nota, as loaded from `orders` with its payments. */
export interface TransactionDashboardOrderInput {
  id: number;
  code: string;
  /** Jakarta business date, `YYYY-MM-DD`. */
  businessDate: string;
  /** The NNN part of the code — the second sort key, so same-day notas keep
   *  the order they were written in even after a midnight-crossing shift. */
  dailySeq: number;
  shiftId: number;
  /** Denormalised on the nota; `null`/blank for a walk-in with no name. */
  customerName: string | null;
  total: string;
  paidAmount: string;
  /** Piutang: the part of `total` not received yet. */
  balance: string;
  status: string;
  /** True when `orders.voided_at` is set. */
  voided: boolean;
  payments: TransactionDashboardPaymentInput[];
}

/** One shift template of the branch, as loaded from `shift_templates`. */
export interface TransactionDashboardShiftInput {
  id: number;
  name: string;
  /** `HH:MM`, already formatted by the repository (a TIME(0) column may arrive
   *  as a Date or a string). */
  startTime: string;
  endTime: string;
  isActive: boolean;
}

/** One ACTIVE expense of the branch, as loaded from `expenses`. */
export interface TransactionDashboardExpenseInput {
  amount: string;
  /** Jakarta calendar date of `recorded_at`, `YYYY-MM-DD`. */
  businessDate: string;
}

/** The window the caller asked for, already validated and preset-resolved. */
export interface TransactionDashboardPeriod {
  from: string;
  to: string;
  bucketDays: number;
  /** Caps `orders.items` only — the summary always covers the whole range. */
  limit: number;
  /**
   * When true, the nota LIST also carries voided notas (flagged `voided: true`).
   * It never changes a money figure, a chart bar or a legend total.
   */
  includeVoided: boolean;
}

export interface TransactionDashboardSummary {
  cash: string;
  qris: string;
  expenses: string;
  netProfit: string;
  /** Revenue invoiced, including the part not paid yet. */
  billed: string;
  /** Non-voided notas in the range. */
  orderCount: number;
  receivable: { amount: string; orderCount: number };
}

/** One legend entry — a shift template with its total for the WHOLE period. */
export interface TransactionDashboardShiftLegend {
  id: number;
  name: string;
  startTime: string;
  endTime: string;
  total: string;
}

export interface TransactionDashboardChartSegment {
  shiftId: number;
  name: string;
  total: string;
}

export interface TransactionDashboardChartBucket {
  /** 0-based position from `period.from` — a stable x-axis index. */
  index: number;
  start: string;
  end: string;
  /** Display text for the chart axis, e.g. `1-7 Nov`, `29 Nov-5 Des`. */
  label: string;
  total: string;
  /**
   * ONE entry per shift in `shifts[]`, in the same order, zeros included: the
   * client stacks these bars and needs a stable series order to colour them.
   */
  segments: TransactionDashboardChartSegment[];
}

export interface TransactionDashboardNota {
  id: number;
  code: string;
  businessDate: string;
  shiftName: string;
  /** `-` when the nota carries no customer name. */
  customerName: string;
  total: string;
  paidAmount: string;
  balance: string;
  status: string;
  /** True when `orders.voided_at` is set or the status is CANCELLED. */
  voided: boolean;
  /** Distinct payment methods of this nota, alphabetical. */
  paymentMethods: string[];
}

export interface TransactionDashboard {
  /** `null` = consolidated view across every branch. */
  branch: { id: number; name: string } | null;
  period: { from: string; to: string; days: number; bucketDays: number; includeVoided: boolean };
  summary: TransactionDashboardSummary;
  shifts: TransactionDashboardShiftLegend[];
  chart: { bucketDays: number; maxTotal: string; buckets: TransactionDashboardChartBucket[] };
  /**
   * `total` = rows the list is ALLOWED to show (so it respects `includeVoided`),
   * `voided` = voided notas in the range regardless of the flag, `returned` =
   * `items.length` after `limit` truncation.
   */
  orders: { total: number; returned: number; voided: number; items: TransactionDashboardNota[] };
}

/** Everything the builder needs; already scoped and already in range. */
export interface TransactionDashboardInput {
  branch: { id: number; name: string } | null;
  period: TransactionDashboardPeriod;
  orders: TransactionDashboardOrderInput[];
  shifts: TransactionDashboardShiftInput[];
  expenses: TransactionDashboardExpenseInput[];
}

/** Persistence contract. `null` = the requested branch does not exist (404). */
export interface TransactionDashboardRepository {
  computeTransactionDashboard(
    branchId: number | null,
    period: TransactionDashboardPeriod
  ): Promise<TransactionDashboard | null>;
}

// ────────────────────────────────────────────────────────────────────────────
// Date arithmetic
//
// Date-only values are handled as UTC midnights of the literal `YYYY-MM-DD`
// string. They are calendar labels, not instants: `2026-11-01` is the 1st of
// November in Jakarta whatever the process timezone is, so parsing it with a
// local-time constructor would shift the whole report by a day on a UTC server.
// ────────────────────────────────────────────────────────────────────────────

const DATE_ONLY_RE = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

/** Indonesian month abbreviations — user-facing copy on the chart axis. */
const MONTH_ABBR = ['Jan', 'Feb', 'Mar', 'Apr', 'Mei', 'Jun', 'Jul', 'Agu', 'Sep', 'Okt', 'Nov', 'Des'];

/**
 * `YYYY-MM-DD` -> a UTC-midnight Date, or null when the string is not a real
 * calendar day. The round-trip check rejects `2026-02-30` (which `Date.UTC`
 * would silently roll into March) instead of reporting a period the caller
 * never asked for.
 */
export function parseDateOnly(value: string): Date | null {
  if (!DATE_ONLY_RE.test(value)) return null;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  if (date.getUTCFullYear() !== year || date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) {
    return null;
  }
  return date;
}

export function formatDateOnly(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * DAY_MS);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function diffDays(from: Date, to: Date): number {
  return Math.round((to.getTime() - from.getTime()) / DAY_MS);
}

/** Inclusive day count of [from, to]. */
export function countDaysInclusive(from: string, to: string): number {
  const start = parseDateOnly(from);
  const end = parseDateOnly(to);
  if (!start || !end) return 0;
  return diffDays(start, end) + 1;
}

/** Last calendar day of the month `date` falls in. */
export function lastDayOfMonth(date: Date): Date {
  // Day 0 of the NEXT month is the last day of this one — no month-length table.
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0));
}

/**
 * Axis label for one bucket.
 *
 * Indonesian abbreviations are deliberate: this string is drawn on the Android
 * chart and read by an Indonesian shop owner. It is the ONE place in this
 * module where non-English copy is correct.
 */
export function bucketLabel(start: Date, end: Date): string {
  const sameMonth = start.getUTCMonth() === end.getUTCMonth() && start.getUTCFullYear() === end.getUTCFullYear();
  const startMonth = MONTH_ABBR[start.getUTCMonth()];
  const endMonth = MONTH_ABBR[end.getUTCMonth()];

  if (diffDays(start, end) === 0) return `${start.getUTCDate()} ${startMonth}`;
  if (sameMonth) return `${start.getUTCDate()}-${end.getUTCDate()} ${endMonth}`;
  return `${start.getUTCDate()} ${startMonth}-${end.getUTCDate()} ${endMonth}`;
}

// ────────────────────────────────────────────────────────────────────────────
// Builder
// ────────────────────────────────────────────────────────────────────────────

/** Normalise any decimal string to the 2-decimal wire form. */
function money(value: string): string {
  return fromCents(toCents(value));
}

/** A nota's customer name, or `-` when the nota carries none (walk-in). */
function displayCustomerName(name: string | null): string {
  const trimmed = (name ?? '').trim();
  return trimmed === '' ? '-' : trimmed;
}

/**
 * Build the whole dashboard from loaded rows.
 *
 * The input is expected to be pre-filtered by branch and by business date; the
 * range filter below is repeated anyway because this is the function that
 * DEFINES what the numbers mean. A caller that hands over a wider set gets the
 * same answer as one that filtered in SQL, instead of a silently larger total.
 */
export function buildTransactionDashboard(input: TransactionDashboardInput): TransactionDashboard {
  const { period } = input;
  const fromDate = parseDateOnly(period.from);
  const toDate = parseDateOnly(period.to);
  if (!fromDate || !toDate) {
    // The HTTP layer validates the range before this point; reaching here means
    // a caller built the input by hand, and a guessed range would be worse than
    // a loud failure.
    throw new Error(`invalid period ${period.from}..${period.to}`);
  }

  // EVERY row inside the window, voided included: `orders.voided` has to be
  // countable whether or not the caller asked to see the rows.
  const inRange = input.orders.filter(
    (order) => order.businessDate >= period.from && order.businessDate <= period.to
  );
  // The money pass NEVER sees a voided row. This is the collection every column,
  // every legend total and every chart segment below is built from, so the flag
  // cannot move a figure even by accident.
  const billable = inRange.filter((order) => !order.voided);

  // ── money columns ────────────────────────────────────────────────────────
  let cashCents = 0;
  let qrisCents = 0;
  let billedCents = 0;
  let receivableCents = 0;
  let receivableCount = 0;

  // Per-shift totals for the legend AND the chart, accumulated in one pass so
  // the two can never disagree.
  const shiftTotalCents = new Map<number, number>();
  // `bucketIndex|shiftId` -> cents, for the stacked series.
  const segmentCents = new Map<string, number>();

  const bucketCount = Math.max(1, Math.ceil(countDaysInclusive(period.from, period.to) / period.bucketDays));
  const bucketIndexOf = (businessDate: string): number => {
    const date = parseDateOnly(businessDate);
    if (!date) return 0;
    return Math.min(bucketCount - 1, Math.max(0, Math.floor(diffDays(fromDate, date) / period.bucketDays)));
  };

  for (const order of billable) {
    const totalCents = toCents(order.total);
    billedCents += totalCents;
    shiftTotalCents.set(order.shiftId, (shiftTotalCents.get(order.shiftId) ?? 0) + totalCents);

    const segmentKey = `${bucketIndexOf(order.businessDate)}|${order.shiftId}`;
    segmentCents.set(segmentKey, (segmentCents.get(segmentKey) ?? 0) + totalCents);

    for (const payment of order.payments) {
      if (payment.method === 'CASH') cashCents += toCents(payment.amount);
      else if (payment.method === 'QRIS') qrisCents += toCents(payment.amount);
    }

    // Piutang is counted only when POSITIVE: a zero balance is a paid nota, and
    // a negative one would be a data defect, not a credit to net out.
    const balanceCents = toCents(order.balance);
    if (balanceCents > 0) {
      receivableCents += balanceCents;
      receivableCount += 1;
    }
  }

  const expensesCents = input.expenses
    .filter((expense) => expense.businessDate >= period.from && expense.businessDate <= period.to)
    .reduce((sum, expense) => sum + toCents(expense.amount), 0);

  const summary: TransactionDashboardSummary = {
    cash: fromCents(cashCents),
    qris: fromCents(qrisCents),
    expenses: fromCents(expensesCents),
    netProfit: fromCents(cashCents + qrisCents - expensesCents),
    billed: fromCents(billedCents),
    orderCount: billable.length,
    receivable: { amount: fromCents(receivableCents), orderCount: receivableCount },
  };

  // ── shift legend ─────────────────────────────────────────────────────────
  // BRANCH view: a template earns a legend entry when it is ACTIVE (the shop
  // offers it) or when a nota in range actually used it — an inactive template
  // that still carries sales must stay visible, or its money would vanish from
  // the chart. The owner opens one branch and expects to see the shift plan of
  // that branch, zeros included, because a dead SORE shift is itself the news.
  //
  // CONSOLIDATED view: `input.shifts` is the union of every branch's templates,
  // so "active" is meaningless — every branch contributes its own PAGI/SORE/
  // MALAM and the legend would list a dozen series, most of them zero, several
  // sharing a name. The owner's question there is "which shift earned it across
  // the business", so a template only earns a series when it actually carried
  // revenue in the range.
  //
  // Order is wall-clock start time, so PAGI/SORE/MALAM read top to bottom.
  const consolidated = input.branch === null;
  const shifts: TransactionDashboardShiftLegend[] = input.shifts
    .filter((shift) =>
      consolidated
        ? (shiftTotalCents.get(shift.id) ?? 0) > 0
        : shift.isActive || shiftTotalCents.has(shift.id)
    )
    .sort((a, b) => hhmmToMinutes(a.startTime) - hhmmToMinutes(b.startTime) || a.id - b.id)
    .map((shift) => ({
      id: shift.id,
      name: shift.name,
      startTime: shift.startTime,
      endTime: shift.endTime,
      total: fromCents(shiftTotalCents.get(shift.id) ?? 0),
    }));

  // ── chart ────────────────────────────────────────────────────────────────
  // Consecutive `bucketDays`-day slices anchored at `from`; the last one is
  // clipped at `to` and may be short (a 61-day range in 7s ends with 27-31 Des).
  const buckets: TransactionDashboardChartBucket[] = [];
  let maxTotalCents = 0;
  for (let index = 0; index < bucketCount; index += 1) {
    const start = addDays(fromDate, index * period.bucketDays);
    const end = addDays(start, period.bucketDays - 1);
    const clippedEnd = end.getTime() > toDate.getTime() ? toDate : end;

    let bucketTotalCents = 0;
    const segments: TransactionDashboardChartSegment[] = shifts.map((shift) => {
      const cents = segmentCents.get(`${index}|${shift.id}`) ?? 0;
      bucketTotalCents += cents;
      return { shiftId: shift.id, name: shift.name, total: fromCents(cents) };
    });

    maxTotalCents = Math.max(maxTotalCents, bucketTotalCents);
    buckets.push({
      index,
      start: formatDateOnly(start),
      end: formatDateOnly(clippedEnd),
      label: bucketLabel(start, clippedEnd),
      total: fromCents(bucketTotalCents),
      segments,
    });
  }

  // ── nota list ────────────────────────────────────────────────────────────
  // Newest first: business date, then the daily sequence. `limit` truncates the
  // LIST only, which is why `returned` and `total` are both reported — a client
  // that shows "menampilkan 50 dari 214 nota" needs the real count.
  //
  // `listScope` is the ONLY place `includeVoided` is allowed to act: with the
  // flag off it is the same non-voided collection the money pass used, with it
  // on the cancelled rows join the list (and nothing else).
  const listScope = period.includeVoided ? inRange : billable;
  const shiftNameById = new Map(input.shifts.map((shift) => [shift.id, shift.name]));
  const items: TransactionDashboardNota[] = [...listScope]
    .sort((a, b) => b.businessDate.localeCompare(a.businessDate) || b.dailySeq - a.dailySeq)
    .slice(0, period.limit)
    .map((order) => ({
      id: order.id,
      code: order.code,
      businessDate: order.businessDate,
      shiftName: shiftNameById.get(order.shiftId) ?? `Shift #${order.shiftId}`,
      customerName: displayCustomerName(order.customerName),
      total: money(order.total),
      paidAmount: money(order.paidAmount),
      balance: money(order.balance),
      status: order.status,
      voided: order.voided,
      paymentMethods: [...new Set(order.payments.map((payment) => payment.method))].sort(),
    }));

  return {
    branch: input.branch,
    period: {
      from: period.from,
      to: period.to,
      days: countDaysInclusive(period.from, period.to),
      bucketDays: period.bucketDays,
      includeVoided: period.includeVoided,
    },
    summary,
    shifts,
    chart: { bucketDays: period.bucketDays, maxTotal: fromCents(maxTotalCents), buckets },
    orders: {
      total: listScope.length,
      returned: items.length,
      // Independent of the flag: a client that lists with the flag off still
      // needs to know how many cancelled notas sit in the period.
      voided: inRange.length - billable.length,
      items,
    },
  };
}

/**
 * Read use case. Scope resolution is identical to the shift recap report: a
 * BRANCH-scoped caller is pinned to its own branch, an ALL-scoped caller may
 * drill into one with X-Branch-Id or read every branch consolidated
 * (`branch: null` in the payload).
 */
export class GetTransactionDashboardUsecase {
  constructor(private readonly repository: TransactionDashboardRepository) {}

  async execute(period: TransactionDashboardPeriod, scope: WriteScope): Promise<TransactionDashboard> {
    const branchId = optionalReadBranchId(scope);
    const dashboard = await this.repository.computeTransactionDashboard(branchId, period);
    if (!dashboard) throw new NotFoundError('Branch');
    return dashboard;
  }
}
