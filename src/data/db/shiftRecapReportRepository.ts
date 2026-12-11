/**
 * Prisma implementation of the SHIFT RECAP report (JSON twin + Excel export).
 *
 * Scope: orders whose business_date is in [from, to] and whose `voided_at` is
 * NULL, in the caller's branch (or every branch in consolidated mode). Rows are
 * one per (business_date, shift, branch, CASHIER), where the cashier set of a
 * group is the union of `orders.created_by_id` and the `received_by_id` of that
 * group's payments.
 *
 * Column sources:
 *   Cash / QRIS — payments of the group's non-voided orders, attributed to the
 *                 cashier who RECEIVED the money (`received_by_id`).
 *   Piutang     — orders.bb_amount, attributed to the cashier who WROTE the
 *                 nota (`created_by_id`).
 *   Nota        — count of that cashier's non-voided orders.
 *   Expenses    — ACTIVE expenses of the branch on the Jakarta calendar date of
 *                 `recorded_at`. Expenses carry NO shift link, so the number is
 *                 reported once per shift group (the SUBTOTAL line) and never
 *                 divided across cashiers.
 *   Item blocks — the paper ledger of the stock item report, per cashier:
 *                 Stok / Sisa come from the stock-movement ladder (a shift-level
 *                 shelf fact, so they are carried on the SUBTOTAL line only),
 *                 Jual / BB / Qris / Cash / Jumlah from the nota's item lines
 *                 with the proportional payment-method split.
 *   Service blocks — Qty / Jumlah of the non-stock services (layanan) rendered
 *                 by that cashier.
 *
 * The stock-movement ladder, the shift-window helpers and the proportional
 * method split are VERBATIM copies of `stockItemReportRepository.ts`: the two
 * reports must agree on the paper columns, and the stock item report is frozen
 * (its endpoints stay exactly as they are).
 *
 * Money is accumulated in integer cents; a DECIMAL through a JS float is how
 * 25000 becomes 24999.999999999996.
 */
import { Prisma } from '@prisma/client';
import { prisma } from '../../config/database';
import {
  ShiftRecapCashierRow,
  ShiftRecapGrandTotal,
  ShiftRecapGroup,
  ShiftRecapItemCell,
  ShiftRecapReport,
  ShiftRecapReportRepository,
  ShiftRecapServiceCell,
  ShiftRecapServiceColumn,
  ShiftRecapSubtotal,
} from '../../domain/reports/shiftRecapReport';

/** Asia/Jakarta is UTC+7 all year (no DST) — a fixed offset is exact. */
const JAKARTA_OFFSET_MS = 7 * 60 * 60 * 1000;

function toCents(value: Prisma.Decimal | number | string): number {
  return Math.round(Number(value) * 100);
}

function fromCents(cents: number): string {
  return (cents / 100).toFixed(2);
}

/** Pieces are fractional after a proportional split; two decimals on the wire. */
function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

/** A TIME(0) column may come back as a Date or a "HH:MM:SS" string. */
function formatHHMM(value: Date | string): string {
  if (value instanceof Date) {
    const h = String(value.getUTCHours()).padStart(2, '0');
    const m = String(value.getUTCMinutes()).padStart(2, '0');
    return `${h}:${m}`;
  }
  return String(value).slice(0, 5);
}

function hhmmToMinutes(hhmm: string): number {
  const [hour, minute] = hhmm.split(':').map(Number);
  return hour * 60 + minute;
}

/** Jakarta-day wall-clock helpers: the sheet is a Jakarta document. */
function jakartaDayStart(date: string): Date {
  return new Date(`${date}T00:00:00.000+07:00`);
}

/** The Jakarta calendar date (`YYYY-MM-DD`) of an instant. */
function jakartaDateOf(value: Date): string {
  return new Date(value.getTime() + JAKARTA_OFFSET_MS).toISOString().slice(0, 10);
}

function shiftWindow(date: string, startHHMM: string, endHHMM: string): { start: Date; end: Date } {
  const startMin = hhmmToMinutes(startHHMM);
  const endMin = hhmmToMinutes(endHHMM);
  // Midnight-crossing (end <= start) runs into the next day; equal start/end
  // is an empty window — treat it as a full day so the report degrades
  // gracefully instead of matching nothing.
  const durationMin = endMin > startMin ? endMin - startMin : (1440 - startMin + endMin) % 1440 || 1440;
  const start = new Date(`${date}T${startHHMM}:00.000+07:00`);
  return { start, end: new Date(start.getTime() + durationMin * 60 * 1000) };
}

interface MovementFacts {
  /** Opening quantity for the window (see computeMovements). */
  stok: number;
  /** quantityAfter of the last movement INSIDE the window, else null. */
  sisaLedger: number | null;
}

interface ServiceRow {
  id: number;
  code: string;
  name: string;
  sortOrder: number;
  branchId: number | null;
}

interface ItemAccum {
  jual: number;
  bb: number;
  qris: number;
  cash: number;
  jumlahCents: number;
}

interface ServiceAccum {
  qty: number;
  jumlahCents: number;
}

interface CashierAccum {
  cashCents: number;
  qrisCents: number;
  receivableCents: number;
  orderCount: number;
  /** Garment pieces of this cashier's notas — a header fact, summed like orderCount. */
  garmentCount: number;
}

interface GroupAccum {
  date: string;
  shiftId: number;
  branchId: number;
  cashCents: number;
  qrisCents: number;
  receivableCents: number;
  orderCount: number;
  /** Garment pieces of this group's notas, reported once on the SUBTOTAL line. */
  garmentCount: number;
  /** Union of nota creators and money receivers of this group. */
  cashierIds: Set<number>;
}

function emptyItem(): ItemAccum {
  return { jual: 0, bb: 0, qris: 0, cash: 0, jumlahCents: 0 };
}

function emptyService(): ServiceAccum {
  return { qty: 0, jumlahCents: 0 };
}

function emptyCashier(): CashierAccum {
  return { cashCents: 0, qrisCents: 0, receivableCents: 0, orderCount: 0, garmentCount: 0 };
}

/** Accumulate into `map[key]`, creating the bucket on first touch. */
function bucket<T>(map: Map<string, T>, key: string, create: () => T): T {
  let acc = map.get(key);
  if (!acc) {
    acc = create();
    map.set(key, acc);
  }
  return acc;
}

export class PrismaShiftRecapReportRepository implements ShiftRecapReportRepository {
  async computeShiftRecapReport(
    branchId: number | null,
    from: string,
    to: string
  ): Promise<ShiftRecapReport | null> {
    // Consolidated mode (branchId = null): the report covers EVERY branch — row
    // identity becomes (business_date, shift, branch, cashier), each row tagged
    // with branchId/branchName, and the summary reports branchId: null /
    // branchName: 'ALL BRANCHES'. The where clauses simply drop the branch
    // filter; the per-row stock facts are still computed per branch (a shelf is
    // per branch by design, never summed).
    const consolidated = branchId == null;

    if (!consolidated) {
      const branch = await prisma.branch.findFirst({
        where: { id: branchId },
        select: { id: true, name: true, code: true },
      });
      if (!branch) return null;
    }

    const branchFilter = consolidated ? {} : { branchId };

    const fromDate = new Date(`${from}T00:00:00.000Z`);
    const toDate = new Date(`${to}T00:00:00.000Z`);

    // ITEM columns: exactly the stock item report's catalogue — one 7-column
    // block per ACTIVE stock-tracked ITEM service.
    let itemServices: ShiftRecapServiceColumn[] = await prisma.service.findMany({
      where: { category: 'ITEM', tracksStock: true, isActive: true },
      select: { id: true, code: true, name: true },
      orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
    });
    const itemServiceIds = new Set(itemServices.map((service) => service.id));

    // One batched read of every in-range non-voided nota with its payments and
    // its lines. Everything below aggregates in memory — never one query per
    // (date, shift, cashier) row.
    const orders = await prisma.order.findMany({
      where: { ...branchFilter, businessDate: { gte: fromDate, lte: toDate }, voidedAt: null },
      select: {
        branchId: true,
        businessDate: true,
        shiftId: true,
        createdById: true,
        subtotal: true,
        bbAmount: true,
        garmentCount: true,
        payments: { select: { method: true, amount: true, receivedById: true } },
        items: { select: { serviceId: true, qty: true, subtotal: true } },
      },
    });

    // Only services actually sold in the range get a column block. An active
    // catalogue entry with zero sales would otherwise print a block of empty
    // columns (the fixture-garbage services that used to pollute the sheet).
    // `itemServiceIds` above stays the FULL catalogue on purpose: it is what
    // classifies a line as ITEM vs SERVICE, not what gets a column.
    const soldServiceIds = new Set<number>();
    for (const order of orders) {
      for (const line of order.items) soldServiceIds.add(line.serviceId);
    }
    itemServices = itemServices.filter((service) => soldServiceIds.has(service.id));

    const groups = new Map<string, GroupAccum>();
    const cashierAcc = new Map<string, CashierAccum>(); // `groupKey|cashierId`
    const cashierItemAcc = new Map<string, ItemAccum>(); // `groupKey|cashierId|serviceId`
    const cashierServiceAcc = new Map<string, ServiceAccum>();
    const groupItemAcc = new Map<string, ItemAccum>(); // `groupKey|serviceId`
    const groupServiceAcc = new Map<string, ServiceAccum>();

    for (const order of orders) {
      const date = order.businessDate.toISOString().slice(0, 10);
      const groupKey = `${date}|${order.shiftId}|${order.branchId}`;

      const group = bucket(groups, groupKey, () => ({
        date,
        shiftId: order.shiftId,
        branchId: order.branchId,
        cashCents: 0,
        qrisCents: 0,
        receivableCents: 0,
        orderCount: 0,
        garmentCount: 0,
        cashierIds: new Set<number>(),
      }));

      const subtotalCents = toCents(order.subtotal);
      const bbCents = toCents(order.bbAmount);
      let qrisCents = 0;
      let cashCents = 0;
      for (const payment of order.payments) {
        if (payment.method === 'QRIS') qrisCents += toCents(payment.amount);
        else if (payment.method === 'CASH') cashCents += toCents(payment.amount);
      }

      group.receivableCents += bbCents;
      group.orderCount += 1;
      group.garmentCount += order.garmentCount;
      if (order.createdById != null) group.cashierIds.add(order.createdById);

      // Money columns follow the RECEIVER of the money.
      for (const payment of order.payments) {
        if (payment.receivedById == null) continue;
        group.cashierIds.add(payment.receivedById);
        const acc = bucket(cashierAcc, `${groupKey}|${payment.receivedById}`, emptyCashier);
        const cents = toCents(payment.amount);
        if (payment.method === 'CASH') {
          acc.cashCents += cents;
          group.cashCents += cents;
        } else if (payment.method === 'QRIS') {
          acc.qrisCents += cents;
          group.qrisCents += cents;
        }
      }

      // Piutang, the nota count and the garment pieces follow the AUTHOR of the nota.
      const creatorId = order.createdById;
      if (creatorId != null) {
        const acc = bucket(cashierAcc, `${groupKey}|${creatorId}`, emptyCashier);
        acc.receivableCents += bbCents;
        acc.orderCount += 1;
        acc.garmentCount += order.garmentCount;
      }

      for (const line of order.items) {
        const qty = Number(line.qty);
        const lineCents = toCents(line.subtotal);

        if (itemServiceIds.has(line.serviceId)) {
          const groupItem = bucket(groupItemAcc, `${groupKey}|${line.serviceId}`, emptyItem);
          groupItem.jual += qty;
          groupItem.jumlahCents += lineCents;

          // Split the nota's settlement across its item lines, proportional to
          // each line's share of the nota total: pieces paid by method =
          // qty x (method money / nota subtotal). A free nota (subtotal 0) has
          // no money to split — its pieces still count in Jual.
          if (subtotalCents > 0) {
            groupItem.bb += (qty * bbCents) / subtotalCents;
            groupItem.qris += (qty * qrisCents) / subtotalCents;
            groupItem.cash += (qty * cashCents) / subtotalCents;
          }

          if (creatorId != null) {
            const acc = bucket(cashierItemAcc, `${groupKey}|${creatorId}|${line.serviceId}`, emptyItem);
            acc.jual += qty;
            acc.jumlahCents += lineCents;
            if (subtotalCents > 0) {
              acc.bb += (qty * bbCents) / subtotalCents;
              acc.qris += (qty * qrisCents) / subtotalCents;
              acc.cash += (qty * cashCents) / subtotalCents;
            }
          }
          continue;
        }

        // Non-stock services are branch-scoped (see serviceColumnsByBranch), so
        // the filter is applied after the per-branch lists are known.
        const groupService = bucket(groupServiceAcc, `${groupKey}|${line.serviceId}`, emptyService);
        groupService.qty += qty;
        groupService.jumlahCents += lineCents;

        if (creatorId != null) {
          const acc = bucket(cashierServiceAcc, `${groupKey}|${creatorId}|${line.serviceId}`, emptyService);
          acc.qty += qty;
          acc.jumlahCents += lineCents;
        }
      }
    }

    const rowDefs = [...groups.values()].sort(
      (a, b) => a.date.localeCompare(b.date) || a.branchId - b.branchId || a.shiftId - b.shiftId
    );

    // Branch names + shift templates in one query each.
    const groupBranchIds = [...new Set(rowDefs.map((row) => row.branchId))];
    const branches = groupBranchIds.length
      ? await prisma.branch.findMany({
          where: { id: { in: groupBranchIds } },
          select: { id: true, name: true },
        })
      : [];
    const branchNameById = new Map(branches.map((branch) => [branch.id, branch.name]));

    const shiftIds = [...new Set(rowDefs.map((row) => row.shiftId))];
    const templates = shiftIds.length
      ? await prisma.shiftTemplate.findMany({
          where: { id: { in: shiftIds } },
          select: { id: true, name: true, startTime: true, endTime: true },
        })
      : [];
    const templateById = new Map(
      templates.map((template) => [
        template.id,
        {
          name: template.name,
          start: formatHHMM(template.startTime),
          end: formatHHMM(template.endTime),
        },
      ])
    );

    // SERVICE columns (layanan): non-stock, ACTIVE, and NOT unitType COIN —
    // "Tambah Koin" is a wallet top-up, not a service rendered, so it must
    // never become a column. Branch-owned private services (services.branch_id
    // non-NULL) are only offered to their own branch's rows; in consolidated
    // mode the header is the UNION of every branch's list, but a row only ever
    // fills the blocks its own branch offers.
    const serviceBranchIds = consolidated ? groupBranchIds : [branchId as number];
    const serviceSelect = { id: true, code: true, name: true, sortOrder: true, branchId: true } as const;
    const [globalServices, privateServices] = await Promise.all([
      prisma.service.findMany({
        where: { tracksStock: false, isActive: true, unitType: { not: 'COIN' }, branchId: null },
        select: serviceSelect,
        orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
      }),
      serviceBranchIds.length
        ? prisma.service.findMany({
            where: {
              tracksStock: false,
              isActive: true,
              unitType: { not: 'COIN' },
              branchId: { in: serviceBranchIds },
            },
            select: serviceSelect,
            orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }],
          })
        : Promise.resolve([] as ServiceRow[]),
    ]);

    const servicesByBranch = new Map<number, ShiftRecapServiceColumn[]>();
    for (const id of serviceBranchIds) {
      const merged = [...globalServices, ...privateServices.filter((service) => service.branchId === id)]
        .sort((a, b) => a.sortOrder - b.sortOrder || a.id - b.id)
        .map((service) => ({ id: service.id, code: service.code, name: service.name }));
      servicesByBranch.set(id, merged);
    }

    let serviceColumns: ShiftRecapServiceColumn[] = [];
    if (consolidated) {
      const seen = new Set<number>();
      const union = [...globalServices, ...privateServices].sort(
        (a, b) => a.sortOrder - b.sortOrder || a.id - b.id
      );
      for (const service of union) {
        if (seen.has(service.id)) continue;
        seen.add(service.id);
        serviceColumns.push({ id: service.id, code: service.code, name: service.name });
      }
    } else {
      serviceColumns.push(...(servicesByBranch.get(branchId as number) ?? []));
    }
    // Same rule as the ITEM blocks: no sales in the range, no column block.
    serviceColumns = serviceColumns.filter((service) => soldServiceIds.has(service.id));

    const serviceIdsByBranch = new Map<number, Set<number>>();
    for (const [id, list] of servicesByBranch) {
      serviceIdsByBranch.set(id, new Set(list.map((service) => service.id)));
    }

    // Drop service accumulations that are not a column of that row's branch —
    // a private service of branch B must never contribute to branch A's row.
    for (const key of [...groupServiceAcc.keys()]) {
      const [, , rowBranchId, serviceId] = key.split('|');
      const allowed = serviceIdsByBranch.get(Number(rowBranchId));
      if (!allowed?.has(Number(serviceId))) groupServiceAcc.delete(key);
    }
    for (const key of [...cashierServiceAcc.keys()]) {
      // `${groupKey}|${cashierId}|${serviceId}` — groupKey is itself 3 parts.
      const parts = key.split('|');
      const rowBranchId = Number(parts[2]);
      const serviceId = Number(parts[4]);
      const allowed = serviceIdsByBranch.get(rowBranchId);
      if (!allowed?.has(serviceId)) cashierServiceAcc.delete(key);
    }

    // Expenses: branch + Jakarta calendar date of recorded_at, ACTIVE only.
    // There is no shift link, so this is a per-(branch, date) fact that the
    // SUBTOTAL line reports once.
    const expenseBranchIds = consolidated ? groupBranchIds : [branchId as number];
    const expenses = expenseBranchIds.length
      ? await prisma.expense.findMany({
          where: {
            branchId: { in: expenseBranchIds },
            status: 'ACTIVE',
            recordedAt: {
              gte: jakartaDayStart(from),
              lt: new Date(jakartaDayStart(to).getTime() + 24 * 60 * 60 * 1000),
            },
          },
          select: { branchId: true, amount: true, recordedAt: true },
        })
      : [];
    const expenseByBranchDate = new Map<string, number>(); // `branchId|date`
    for (const expense of expenses) {
      const key = `${expense.branchId}|${jakartaDateOf(expense.recordedAt)}`;
      expenseByBranchDate.set(key, (expenseByBranchDate.get(key) ?? 0) + toCents(expense.amount));
    }

    // Cashier display names in ONE query.
    const cashierIds = new Set<number>();
    for (const group of rowDefs) for (const id of group.cashierIds) cashierIds.add(id);
    const users = cashierIds.size
      ? await prisma.user.findMany({ where: { id: { in: [...cashierIds] } }, select: { id: true, name: true } })
      : [];
    const userNameById = new Map(users.map((user) => [user.id, user.name]));

    // Stock movement facts per (group, item service) — see computeMovements.
    const movementFacts = new Map<string, MovementFacts>();
    await Promise.all(
      rowDefs.flatMap((group) =>
        itemServices.map(async (service) => {
          const template = templateById.get(group.shiftId);
          const window = template ? shiftWindow(group.date, template.start, template.end) : null;
          const facts = await this.computeMovements(group.branchId, service.id, group.date, window);
          movementFacts.set(`${group.date}|${group.shiftId}|${group.branchId}|${service.id}`, facts);
        })
      )
    );

    const reportGroups: ShiftRecapGroup[] = [];
    const allRows: ShiftRecapCashierRow[] = [];

    for (const group of rowDefs) {
      const groupKey = `${group.date}|${group.shiftId}|${group.branchId}`;
      const shiftName = templateById.get(group.shiftId)?.name ?? `Shift #${group.shiftId}`;
      const branchName = branchNameById.get(group.branchId) ?? `Branch #${group.branchId}`;
      const allowedServiceIds = serviceIdsByBranch.get(group.branchId) ?? new Set<number>();

      const cashierRows: ShiftRecapCashierRow[] = [...group.cashierIds]
        .map((id) => ({
          id,
          name: userNameById.get(id) ?? `User #${id}`,
        }))
        .sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id)
        .map(({ id, name }) => {
          const acc = cashierAcc.get(`${groupKey}|${id}`) ?? emptyCashier();

          const items: Record<number, ShiftRecapItemCell> = {};
          let totalCents = 0;
          for (const service of itemServices) {
            const item = cashierItemAcc.get(`${groupKey}|${id}|${service.id}`);
            totalCents += item?.jumlahCents ?? 0;
            items[service.id] = {
              // The opening/remaining shelf belongs to the SHIFT, not to the
              // cashier — null here, filled on the SUBTOTAL line.
              stok: null,
              jual: item?.jual ?? 0,
              sisa: null,
              bb: round2(item?.bb ?? 0),
              qris: round2(item?.qris ?? 0),
              cash: round2(item?.cash ?? 0),
              jumlah: fromCents(item?.jumlahCents ?? 0),
            };
          }

          const services: Record<number, ShiftRecapServiceCell> = {};
          for (const service of serviceColumns) {
            if (!allowedServiceIds.has(service.id)) continue;
            const row = cashierServiceAcc.get(`${groupKey}|${id}|${service.id}`);
            totalCents += row?.jumlahCents ?? 0;
            services[service.id] = { qty: row?.qty ?? 0, jumlah: fromCents(row?.jumlahCents ?? 0) };
          }

          return {
            date: group.date,
            shiftId: group.shiftId,
            shiftName,
            branchId: group.branchId,
            branchName,
            cashierUserId: id,
            cashierName: name,
            cash: fromCents(acc.cashCents),
            qris: fromCents(acc.qrisCents),
            receivable: fromCents(acc.receivableCents),
            orderCount: acc.orderCount,
            garmentCount: acc.garmentCount,
            items,
            services,
            total: fromCents(totalCents),
          } satisfies ShiftRecapCashierRow;
        });

      const items: Record<number, ShiftRecapItemCell> = {};
      let subtotalCents = 0;
      for (const service of itemServices) {
        const facts =
          movementFacts.get(`${groupKey}|${service.id}`) ?? { stok: 0, sisaLedger: null };
        const acc = groupItemAcc.get(`${groupKey}|${service.id}`);
        const jual = acc?.jual ?? 0;
        subtotalCents += acc?.jumlahCents ?? 0;
        items[service.id] = {
          stok: facts.stok,
          jual,
          sisa: facts.stok - jual,
          bb: round2(acc?.bb ?? 0),
          qris: round2(acc?.qris ?? 0),
          cash: round2(acc?.cash ?? 0),
          jumlah: fromCents(acc?.jumlahCents ?? 0),
        };
      }

      const services: Record<number, ShiftRecapServiceCell> = {};
      for (const service of serviceColumns) {
        if (!allowedServiceIds.has(service.id)) continue;
        const acc = groupServiceAcc.get(`${groupKey}|${service.id}`);
        subtotalCents += acc?.jumlahCents ?? 0;
        services[service.id] = { qty: acc?.qty ?? 0, jumlah: fromCents(acc?.jumlahCents ?? 0) };
      }

      const subtotal: ShiftRecapSubtotal = {
        date: group.date,
        shiftId: group.shiftId,
        shiftName,
        branchId: group.branchId,
        branchName,
        cash: fromCents(group.cashCents),
        qris: fromCents(group.qrisCents),
        receivable: fromCents(group.receivableCents),
        orderCount: group.orderCount,
        garmentCount: group.garmentCount,
        // Expenses are branch+date scoped: reported once per shift group, never
        // divided across the group's cashiers.
        expenses: fromCents(expenseByBranchDate.get(`${group.branchId}|${group.date}`) ?? 0),
        items,
        services,
        total: fromCents(subtotalCents),
      };

      reportGroups.push({
        date: group.date,
        shiftId: group.shiftId,
        shiftName,
        branchId: group.branchId,
        branchName,
        cashierRows,
        subtotal,
      });
      allRows.push(...cashierRows);
    }

    // Grand total mirrors what the sheet's JUMLAH line sums: the CASHIER rows
    // (so the JSON and the Excel formula can never disagree). Expenses are the
    // exception — they are summed over DISTINCT (branch, date) pairs, because a
    // date's expenses would otherwise be counted once per shift.
    const grand: ShiftRecapGrandTotal = {
      cash: '0.00',
      qris: '0.00',
      receivable: '0.00',
      orderCount: 0,
      garmentCount: 0,
      expenses: '0.00',
      items: {},
      services: {},
      total: '0.00',
    };
    let grandCash = 0;
    let grandQris = 0;
    let grandReceivable = 0;
    let grandOrderCount = 0;
    let grandGarmentCount = 0;
    let grandTotalCents = 0;
    const grandItemCents = new Map<number, number>();
    const grandServiceCents = new Map<number, number>();

    for (const row of allRows) {
      grandCash += toCents(row.cash);
      grandQris += toCents(row.qris);
      grandReceivable += toCents(row.receivable);
      grandOrderCount += row.orderCount;
      grandGarmentCount += row.garmentCount;
      grandTotalCents += toCents(row.total);
      for (const service of itemServices) {
        const cell = row.items[service.id];
        if (!cell) continue;
        grandItemCents.set(service.id, (grandItemCents.get(service.id) ?? 0) + toCents(cell.jumlah));
      }
      for (const service of serviceColumns) {
        const cell = row.services[service.id];
        if (!cell) continue;
        grandServiceCents.set(service.id, (grandServiceCents.get(service.id) ?? 0) + toCents(cell.jumlah));
      }
    }

    for (const service of itemServices) {
      grand.items[service.id] = {
        stok: null,
        jual: 0,
        sisa: null,
        bb: 0,
        qris: 0,
        cash: 0,
        jumlah: fromCents(grandItemCents.get(service.id) ?? 0),
      };
    }
    for (const service of serviceColumns) {
      grand.services[service.id] = {
        qty: 0,
        jumlah: fromCents(grandServiceCents.get(service.id) ?? 0),
      };
    }

    let grandExpenseCents = 0;
    const countedExpenseKeys = new Set<string>();
    for (const group of reportGroups) {
      // One expenses figure per (branch, date) — the first group of that pair
      // owns it, exactly like the Excel JUMLAH formula sums one subtotal cell
      // per branch-date. Summing every subtotal would count a date's expenses
      // twice when the branch ran two shifts.
      const key = `${group.branchId}|${group.date}`;
      if (countedExpenseKeys.has(key)) continue;
      countedExpenseKeys.add(key);
      grandExpenseCents += toCents(group.subtotal.expenses);
    }

    grand.cash = fromCents(grandCash);
    grand.qris = fromCents(grandQris);
    grand.receivable = fromCents(grandReceivable);
    grand.orderCount = grandOrderCount;
    grand.garmentCount = grandGarmentCount;
    grand.expenses = fromCents(grandExpenseCents);
    grand.total = fromCents(grandTotalCents);

    return {
      branchId: consolidated ? null : branchId,
      branchName: consolidated
        ? 'ALL BRANCHES'
        : branchNameById.get(branchId as number) ?? `Branch #${branchId}`,
      from,
      to,
      itemServices,
      services: serviceColumns,
      rows: allRows,
      groups: reportGroups,
      grand,
    };
  }

  /**
   * Movement facts (opening quantity + in-window ledger remainder) for one
   * (branch, service, shift group). Movements of the Jakarta day are scanned in
   * created_at order; a window is only known when the template exists.
   *
   * Verbatim from the stock item report: the two sheets must print the same
   * Stok/Sisa for the same shift.
   */
  private async computeMovements(
    branchId: number,
    serviceId: number,
    date: string,
    window: { start: Date; end: Date } | null
  ): Promise<MovementFacts> {
    if (!window) return { stok: 0, sisaLedger: null };

    const dayStart = jakartaDayStart(date);
    const movements = await prisma.stockMovement.findMany({
      where: { branchId, serviceId, createdAt: { gte: dayStart, lt: window.end } },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { createdAt: true, quantity: true, quantityBefore: true, quantityAfter: true },
    });

    const before = movements.filter((m) => m.createdAt < window.start);
    const inWindow = movements.filter((m) => m.createdAt >= window.start);

    if (before.length > 0) {
      const stok = before[before.length - 1].quantityAfter;
      return { stok, sisaLedger: inWindow.length ? inWindow[inWindow.length - 1].quantityAfter : null };
    }
    if (inWindow.length > 0) {
      // Nobody counted the shelf before the window opened — the first
      // movement's quantityBefore is the opening count by definition.
      return { stok: inWindow[0].quantityBefore, sisaLedger: inWindow[inWindow.length - 1].quantityAfter };
    }

    // No movement that day at all: run the counter backwards from today's
    // branch_stocks.quantity by every movement delta at/after the window end.
    const [stock, after] = await Promise.all([
      prisma.branchStock.findUnique({
        where: { branchId_serviceId: { branchId, serviceId } },
        select: { quantity: true },
      }),
      prisma.stockMovement.aggregate({
        where: { branchId, serviceId, createdAt: { gte: window.end } },
        _sum: { quantity: true },
      }),
    ]);
    return { stok: (stock?.quantity ?? 0) - (after._sum.quantity ?? 0), sisaLedger: null };
  }
}

/** Singleton the HTTP layer imports — one instance per process. */
export const shiftRecapReportRepository = new PrismaShiftRecapReportRepository();
