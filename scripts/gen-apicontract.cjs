/* Build apicontractMobile.json for the laundry Android client.
 * Hits the live dev server (http://localhost:3100) with seeded superadmin
 * credentials and captures REAL request/response examples per screen.
 * Output: docs/apicontractMobile.json (git-tracked). Run: node scripts/gen-apicontract.cjs
 */
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const BASE = 'http://localhost:3100';
const CRED = {
  email: process.env.SEED_SUPERADMIN_EMAIL,
  password: process.env.SEED_SUPERADMIN_PASSWORD,
};

async function api(method, url, { token, body, branchId } = {}) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers['Authorization'] = `Bearer ${token}`;
  if (branchId) headers['X-Branch-Id'] = String(branchId);
  const res = await fetch(BASE + url, {
    method,
    headers,
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => null);
  return { status: res.status, json };
}

/**
 * Placeholder for a value that must never reach a git-tracked document.
 *
 * Matched on the KEY and only when a non-empty string is actually present, so a
 * legitimately null field stays null: `accountEmail` is null on an employee with
 * no login, and rewriting that to "<email>" would document a non-nullable field
 * that the API does not return. Suffix match on `Email` because `accountEmail`
 * carries the same address as `email` under a different name.
 */
function redact(key, value) {
  if (typeof value !== 'string' || value === '') return undefined;
  if (key === 'token' || key === 'refreshToken') return '<jwt>';
  if (key === 'email' || /Email$/.test(key)) return '<email>';
  // The login identity, not a credential — redacted for a different reason: the
  // generator mints a fresh fixture username on every run, and a document that
  // churns on every regeneration produces a diff nobody reads.
  if (key === 'username' || /Username$/.test(key)) return '<username>';
  if (key === 'password') return '<password>';
  // Self-service password change. `currentPassword` is a REAL credential in the
  // replay — it is the fixture account's username — and `newPassword` is one the
  // client types, so neither may reach a git-tracked document.
  if (key === 'currentPassword' || key === 'newPassword') return '<password>';
  // Returned exactly once on the 201 of POST /api/users — a real credential.
  if (key === 'temporaryPassword') return '<temporary-password>';
  return undefined;
}

/**
 * Document-level stabilization for values that are publishable but NEW on every
 * run: the fixture ids/codes/phones this generator mints, and every id and
 * timestamp the server assigns.
 *
 * Separate concern from `redact` above, deliberately kept out of it: redaction
 * hides a SECRET (a token, a password, an address); stabilization only makes a
 * legitimate EXAMPLE reproducible. The reason is the same one already stated for
 * `username`: a document that churns on every regeneration produces a diff
 * nobody reads, so a real contract change hides in the noise.
 *
 * Applied at the DOCUMENT level, never in the fixtures: `users.phone` and the
 * employee `code` are UNIQUE in the database, so pinning them would turn a row
 * left behind by a crashed run into a 409 on the next one. Uniqueness stays in
 * the DB; only the example value is stabilized.
 *
 * Returns `undefined` for "not mine — leave the value alone", so `trim` can tell
 * a placeholder (which may legitimately be `null`) from a pass-through.
 */
/** Employee codes minted by this generator — see the `code` rule below. */
const FIXTURE_CODE = /^EMP-(?:API|ACCT|NOACC)-[A-Z0-9]+$/;

/**
 * True for a row the database SEEDS and every run reads back unchanged: a
 * catalogue service, a branch, a category, a unit. Recognized by carrying a
 * `code` that is not one this generator minted. Their ids are part of the
 * example (BEDCOVER really is the same id everywhere), so they are published
 * verbatim instead of being flattened to 1.
 */
function isReferenceRow(parent) {
  return (
    parent !== null &&
    typeof parent === 'object' &&
    typeof parent.code === 'string' &&
    !FIXTURE_CODE.test(parent.code)
  );
}

/**
 * True for a nota LINE. Its `id` is not fixture noise: it is the key the client
 * sends back in `itemIds` to settle exactly that line, and the same nota
 * publishes it a second time as `settlement.openItemIds`. Renumbering the line
 * to 1,2 while the block keeps the real id left the two disagreeing, so the
 * documented pickup call could not be built from the documented nota.
 */
function isOrderLine(parent) {
  return (
    parent !== null &&
    typeof parent === 'object' &&
    typeof parent.sortOrder === 'number' &&
    typeof parent.unitType === 'string' &&
    typeof parent.netAmount === 'string'
  );
}

function stabilize(key, value, parent, counters) {
  // Server-assigned auto-increment ids. MUST stay a NUMBER: the client reads
  // them as numbers (apiContract.test.ts asserts typeof data.id === 'number').
  //
  // The value is NOT always 1, and that matters: a document that collapsed every
  // id to the same number made unrelated screens contradict each other — the
  // sell list showed `serviceId: 1` = CK-LIPAT while the availability screen
  // showed `serviceId: 1` = BEDCOVER, so a reader could not tell whether they
  // were the same row. Ids of REFERENCE rows (a catalogue service, a branch, a
  // category — anything carrying a seeded `code`) are stable across runs, so
  // they are published as-is and every screen agrees.
  if (typeof value === 'number' && (key === 'id' || /Id$/.test(key))) {
    // A request HEADER is an instruction, not fixture data: `X-Branch-Id` has to
    // keep the branch the sample rows actually belong to, or the document tells
    // the client to ask branch 1 for a branch 2 nota.
    if (key === 'X-Branch-Id') return undefined;
    if (isReferenceRow(parent)) return undefined;
    if (isOrderLine(parent)) return undefined;
    // A cross-reference to seeded reference data is stable even when the parent
    // row is not: an order item's `serviceId` points at the same catalogue row
    // on every run. Keeping it real is what lets the reader match an order line
    // to the service it names.
    if (key === 'serviceId' || key === 'branchId') return undefined;
    // Rows inside ONE array are distinct entities, so they must not all read
    // `1`. `perCashier` shipped with two different cashiers both showing
    // `userId: 1` — worse than no example at all, because a client cannot tell
    // whether that key identifies a row or is a constant. Count per key, per
    // array: first row 1, second row 2, stable for a given payload.
    if (counters) {
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return next;
    }
    return 1;
  }
  // Timestamps, but only an ISO INSTANT. A date-only field (`joinedAt:
  // "2026-01-01"`, `businessDate`) is a real example and is left alone.
  if (typeof value === 'string' && /At$/.test(key) && /^\d{4}-\d{2}-\d{2}T/.test(value)) {
    return '2026-01-01T00:00:00.000Z';
  }
  // Fixture employee codes only: anchored on the three prefixes this generator
  // mints, so seeded reference data (EMP-010, CK-Lipat, SMK-BS3) is untouched —
  // those are real values the client has to see.
  if (typeof value === 'string' && FIXTURE_CODE.test(value)) return 'EMP-<code>';
  // Fixture phone numbers: the two doors above mint 0812… / 0813… + 8 digits.
  if (typeof value === 'string' && /^081[23]\d{8}$/.test(value)) return '<phone>';
  return undefined;
}

/**
 * @param listLimit how many elements of a top-level array to keep. One is the
 *   default because most screens only need to prove the row SHAPE. The employee
 *   list is the exception: it is the one screen whose rows differ in a boolean
 *   that a client must branch on (`hasAccount`), so one sample would document
 *   only half the contract.
 * @param maxDepth how deep the object graph is walked before it is collapsed to
 *   '...'. Three keeps most payloads readable, but the per-nota report nests its
 *   `quantities` map one level deeper, so that screen asks for more.
 */
function trim(json, depth = 0, listLimit = 1, maxDepth = 3, counters) {
  if (json === null || json === undefined) return json;
  if (Array.isArray(json)) {
    // One counter map per array, shared by its rows only — nested objects inside
    // a row get their own scope, so an inner `id` never steals the outer series.
    const rowCounters = new Map();
    return json
      .slice(0, listLimit)
      .map((item) => trim(item, depth + 1, listLimit, maxDepth, rowCounters));
  }
  if (typeof json === 'object') {
    if (depth > maxDepth) return '...';
    const out = {};
    // Keep every field: a silent key cap drops real contract fields (an order
    // response has ~27 keys, so a 20-key slice truncated changeAmount and
    // cashierName without any warning). Depth is what bounds the document.
    for (const [k, v] of Object.entries(json)) {
      const hidden = redact(k, v);
      if (hidden !== undefined) { out[k] = hidden; continue; }
      // Second pass, for a value that is safe to publish but new on every run.
      // The whole object is handed over so the rule can tell a seeded reference
      // row (id is part of the example) from a fixture row (id is noise).
      const stable = stabilize(k, v, json, counters);
      out[k] = stable !== undefined ? stable : trim(v, depth + 1, listLimit, maxDepth);
    }
    return out;
  }
  if (typeof json === 'string' && json.length > 40) return json.slice(0, 37) + '...';
  return json;
}

/**
 * @param opts optional `{ listLimit, maxDepth }` forwarded to `trim` for the
 *   RESPONSE only. Needed by screens whose payload nests deeper than the default
 *   walk — the per-nota report keeps a `quantities` map under an array item.
 */
function screen(url, method, request, response, opts) {
  const s = { url: BASE + url, method: method.toUpperCase() };
  if (request) s.request = trim(request);
  s.response = opts ? trim(response, 0, opts.listLimit, opts.maxDepth) : trim(response);
  return s;
}

(async () => {
  // login
  const login = await api('POST', '/api/auth/login', { body: CRED });
  if (!login.json?.data?.token) {
    console.error('LOGIN FAILED:', JSON.stringify(login).slice(0, 300));
    process.exit(1);
  }
  const token = login.json.data.token;
  console.log('login ok, scope:', login.json.data.user.scopeType);

  // pick the first branch for ALL-scope profile switching
  const branches = await api('GET', '/api/branches', { token });
  const branch = branches.json.data?.[0];
  console.log('branch:', branch?.id, branch?.name);

  // find a branch that actually HAS customers (seeded customers live in
  // branch 2/3, not the central branch) so the loyalty screen has a sample
  let customerBranch = branch;
  let customers = { status: 404, json: { data: [] } };
  for (const b of branches.json.data || []) {
    const c = await api('GET', '/api/customers', { token, branchId: b.id });
    if (c.json?.data?.length) { customers = c; customerBranch = b; break; }
  }
  console.log('customer branch:', customerBranch?.id, (customers.json?.data || []).length, 'customers');

  // find a branch that actually HAS orders so the nota screens carry a real
  // sample instead of "no seeded order" — the central branch is usually empty
  let orderBranch = branch;
  let ordersPick = { status: 404, json: { data: [] } };
  for (const b of branches.json.data || []) {
    const o = await api('GET', '/api/orders?limit=1', { token, branchId: b.id });
    if (o.json?.data?.length) { ordersPick = o; orderBranch = b; break; }
  }
  console.log('order branch:', orderBranch?.id, (ordersPick.json?.data || []).length, 'order(s)');

  // ---- data collection ----
  const me = await api('GET', '/api/auth/me', { token });
  const roles = await api('GET', '/api/roles', { token });
  // `employees` is captured AFTER the fixture block below, so the payroll list
  // example actually CONTAINS a row with a login and a row without one. Captured
  // here it came back as `data: []` (branch 1 has no seeded staff) and the notes
  // promised three fields no example ever showed.

  const cats = await api('GET', '/api/categories', { token });
  const units = await api('GET', '/api/units', { token });
  const services = await api('GET', '/api/services', { token });
  // The catalogue read an OWNER screen needs: retired rows are part of the
  // catalogue (a retired service can still hold an outlet price), so the
  // default active-only page is not enough and `?isActive=false` is not either
  // — that one returns ONLY retired rows. `includeInactive` is the widening.
  const servicesAll = await api('GET', '/api/services?limit=50&includeInactive=true', { token });
  const resolved = await api('GET', '/api/services/prices/resolved', { token, branchId: branch.id });
  // Fetched here rather than further down: the sample builder below may need to
  // switch an existing override row off, and it must pick one that ALREADY has a
  // row so the run leaves no stray behind.
  const prices = await api('GET', '/api/services/prices', { token, branchId: branch.id });
  // The widened read exists so a retired service's override is never orphaned:
  // the row is invisible in the default list, and the override list alone names
  // it only as a `serviceId` without a flag the client could act on.
  let resolvedAll = await api(
    'GET',
    '/api/services/prices/resolved?includeInactive=true',
    { token, branchId: branch.id },
  );
  // The widened list is ACTIVE-first, so the rows a client actually needs to see
  // in the contract sit at the tail and would be cut by the one-row sample.
  // There are TWO distinct reasons a row is inactive and the sample has to show
  // both, or the reader cannot tell which flag to branch on: one row retired by
  // the central office (`globallyActive: false`) and one this outlet switched
  // off (`disabledByBranch: true`).
  const retiredRows = (res) => (res.json?.data ?? []).filter((row) => row.isActive === false);
  const hasBothReasons = (res) => {
    const rows = retiredRows(res);
    return (
      rows.some((row) => row.globallyActive === false) &&
      rows.some((row) => row.disabledByBranch === true && row.globallyActive !== false)
    );
  };
  // Dev data only guarantees one of the two at any moment — an outlet that has
  // switched everything back on has none of the second kind, and a sample that
  // shows one reason teaches half the rule. The missing case is PRODUCED here,
  // then undone immediately after the sample is built, so the branch ends on the
  // flag it started with. A row that already holds an override is preferred; when
  // the branch has none left to switch, a catalogue row is used and the override
  // the toggle creates is left at the CATALOGUE price, so no effective price
  // moves — the same row an outlet gets by switching that service off by hand.
  let branchDisabledForSample = null;
  if (!hasBothReasons(resolvedAll)) {
    const sellable = (resolvedAll.json?.data ?? []).filter((row) => row.isActive === true);
    const candidate = sellable.find((row) => row.overridden === true) ?? sellable[0];
    if (candidate) {
      await api('PATCH', `/api/services/prices/${candidate.serviceId}/status`, {
        token,
        branchId: branch.id,
        body: { isActive: false },
      });
      branchDisabledForSample = candidate.serviceId;
      resolvedAll = await api('GET', '/api/services/prices/resolved?includeInactive=true', {
        token,
        branchId: branch.id,
      });
    }
  }
  const resolvedRetired = retiredRows(resolvedAll);
  const byCentral = resolvedRetired.find((row) => row.globallyActive === false);
  const byBranch = resolvedRetired.find(
    (row) => row.disabledByBranch === true && row.globallyActive !== false
  );
  const pickedInactive = [byCentral, byBranch].filter(Boolean);
  const resolvedRetiredSample = pickedInactive.length
    ? { ...resolvedAll.json, data: pickedInactive }
    : resolvedAll.json;
  if (branchDisabledForSample !== null) {
    await api('PATCH', `/api/services/prices/${branchDisabledForSample}/status`, {
      token,
      branchId: branch.id,
      body: { isActive: true },
    });
    branchDisabledForSample = null;
  }
  // Branch-level availability toggle. The round trip runs on a service that
  // ALREADY holds an override row, and restores the flag it found, so the run
  // leaves the dev branch exactly as it was: no stray row, no changed state.
  // The captured response is the DISABLE call — that is the action the screen
  // exists for, and its `disabledByBranch: true` / `globallyActive: true` pair
  // is the distinction the client has to render.
  const availabilitySeed = (prices.json?.data ?? [])[0] ?? null;
  let availabilitySample = null;
  if (availabilitySeed) {
    const setStatus = (isActive) =>
      api('PATCH', `/api/services/prices/${availabilitySeed.serviceId}/status`, {
        token,
        branchId: branch.id,
        body: { isActive },
      });
    await setStatus(true);
    availabilitySample = (await setStatus(false)).json;
    if (availabilitySeed.branchActive) await setStatus(true);
  }
  const promos = await api('GET', '/api/promos', { token, branchId: branch.id });
  const loyaltySettings = await api('GET', '/api/loyalty-settings', { token });
  // ---- shift template write surface ----
  // This family has NO delete route (the only activation path is PATCH status),
  // so a fixture cannot be cleaned up through the API the way the employee
  // fixtures are. Drop it straight from the DB before AND after the replay:
  // a leftover row would block the next run's create, because two windows in
  // one branch may not overlap — and it would also leak into the list sample
  // below, so the drop comes first.
  const SHIFT_FIXTURE = 'Shift Fixture';
  // `closeGraceMinutes` is part of the window, not a global setting: this
  // fixture ships a non-default value so the sample proves the field is really
  // per-template instead of echoing the column default back at the client.
  const shiftFixtureWindow = { startTime: '03:00', endTime: '03:30', closeGraceMinutes: 90 };
  const dropShiftFixture = async () => {
    const { prisma } = require('../dist/config/database');
    await prisma.shiftTemplate.deleteMany({ where: { branchId: branch.id, name: SHIFT_FIXTURE } });
  };
  await dropShiftFixture();

  const shiftCreate = await api('POST', '/api/shift-templates', {
    token,
    branchId: branch.id,
    body: { name: SHIFT_FIXTURE, ...shiftFixtureWindow },
  });
  const shiftFixtureId = shiftCreate.json?.data?.id;
  if (!shiftFixtureId) {
    console.error('SHIFT FIXTURE CREATE FAILED:', JSON.stringify(shiftCreate).slice(0, 300));
    process.exit(1);
  }

  // Content-only update: PUT moves the window. `isActive` is NOT accepted here.
  const shiftUpdate = await api('PUT', `/api/shift-templates/${shiftFixtureId}`, {
    token,
    branchId: branch.id,
    body: { endTime: '03:45', closeGraceMinutes: 45 },
  });

  // The refusal a client hits when it sends isActive to PUT. Replayed, not
  // typed out: the exact zod message is what the Android form has to surface.
  const shiftPutRejectsStatus = await api('PUT', `/api/shift-templates/${shiftFixtureId}`, {
    token,
    branchId: branch.id,
    body: { name: SHIFT_FIXTURE, isActive: false },
  });

  // The ONLY activation path.
  const shiftStatus = await api('PATCH', `/api/shift-templates/${shiftFixtureId}/status`, {
    token,
    branchId: branch.id,
    body: { isActive: false },
  });

  // ---- shift closure settlement round trip ----
  // The auto close (logout) then the settle (a cashier counting the drawer).
  // `businessDate` is YESTERDAY on the Jakarta clock: any template window has
  // already ended by then, so the auto close passes its timing guard whatever
  // time of day this generator runs at — and the settle lands well past the
  // fixture's grace, which is exactly the `late: true` half of the rule.
  //
  // A closure row cannot be removed through the API (there is no delete route),
  // so the fixture is dropped straight from the DB right after the capture. It
  // MUST go before the shift-closure list is sampled below, or a fixture row
  // would leak into that example, and before `dropShiftFixture` at the end,
  // whose template delete is blocked by the closure's RESTRICT foreign key.
  const jakartaToday = new Date(Date.now() + 7 * 3600 * 1000).toISOString().slice(0, 10);
  const settleDate = new Date(new Date(`${jakartaToday}T00:00:00.000Z`).getTime() - 24 * 3600 * 1000)
    .toISOString()
    .slice(0, 10);
  const autoClosed = await api('POST', '/api/shift-closures/auto', {
    token,
    branchId: branch.id,
    body: { businessDate: settleDate, shiftTemplateId: shiftFixtureId },
  });
  const settleFixtureId = autoClosed.json?.data?.id;
  if (!settleFixtureId) {
    console.error('SETTLE FIXTURE AUTO-CLOSE FAILED:', JSON.stringify(autoClosed).slice(0, 300));
    process.exit(1);
  }
  const settleCaptured = await api('PATCH', `/api/shift-closures/${settleFixtureId}/settle`, {
    token,
    branchId: branch.id,
    body: { physicalCash: '150000' },
  });
  if (settleCaptured.status !== 200) {
    console.error('SETTLE FIXTURE SETTLE FAILED:', JSON.stringify(settleCaptured).slice(0, 300));
    process.exit(1);
  }
  const dropSettleFixture = async () => {
    const { prisma } = require('../dist/config/database');
    await prisma.shiftClosure.deleteMany({ where: { id: settleFixtureId } });
  };
  await dropSettleFixture();

  // Sampled AFTER the fixture is retired, and that is the point: the central
  // branch starts with no windows at all, so a pre-fixture list would document
  // an empty array and no row shape. A retired row in the sample also proves
  // the list does not filter on status.
  const shiftTemplates = await api('GET', '/api/shift-templates', { token, branchId: branch.id });

  const stocks = await api('GET', '/api/branch-stocks', { token, branchId: branch.id });
  const stockMovements = await api('GET', '/api/branch-stocks/movements', { token, branchId: branch.id });
  const coinBalance = await api('GET', '/api/coin-movements/balance', { token, branchId: branch.id });
  const coinMovements = await api('GET', '/api/coin-movements', { token, branchId: branch.id });
  const orders = ordersPick;

  // The "Pending" tab: the same list narrowed to notas that still owe money.
  // Sampled so the example carries a real piutang (bbAmount > 0) instead of an
  // empty array — an example of `[]` documents the filter as returning nothing.
  const pendingScan = await api('GET', '/api/orders?payment=pending&limit=5', {
    token,
    branchId: orderBranch.id,
  });
  const pendingNotas = pendingScan.json?.data?.length ? pendingScan : null;
  if (!pendingNotas) {
    console.log('no pending nota in branch', orderBranch?.id, '— payment filter example falls back to the plain list');
  }

  // A nota paid in TWO visits is the shape the till gets wrong: the lines paid
  // at drop-off carry no money due, and the pickup visit has to collect only the
  // rest. Sampled on purpose, because an example where every line is open (or
  // every line is paid) documents `settlementLabel` as always null and the
  // `settlement` split as 0-or-nothing — and a contract that never shows the
  // interesting case is exactly how the double-discount bug reached the app.
  const notaScan = await api('GET', '/api/orders?limit=50', { token, branchId: orderBranch.id });
  const twoVisitNota = (notaScan.json?.data || []).find(
    (row) => (row.settlement?.settledLines ?? 0) > 0 && (row.settlement?.openLines ?? 0) > 0
  );
  if (!twoVisitNota) {
    console.log('no partially settled nota in branch', orderBranch?.id, '— settlement example falls back to a fresh nota');
  }
  const notaPick = twoVisitNota ?? orders.json?.data?.[0];

  const order = notaPick
    ? await api('GET', `/api/orders/${notaPick.id}`, { token, branchId: orderBranch.id })
    : { status: 200, json: { note: 'no seeded order — see request body example' } };
  const receipt = notaPick
    ? await api('GET', `/api/orders/${notaPick.id}/receipt`, { token, branchId: orderBranch.id })
    : null;

  // The pickup call of that same nota, built from its own `settlement` block:
  // openAmount is exactly what the open lines add up to, so the documented body
  // cannot trip the exact-sum guard. Falls back to a stub only when the sampled
  // nota has nothing left to collect.
  const liveSettlement = order.json?.data?.settlement;
  const paymentExample =
    liveSettlement && Array.isArray(liveSettlement.openItemIds) && liveSettlement.openItemIds.length > 0
      ? {
          method: 'CASH',
          amount: liveSettlement.openAmount,
          tenderedAmount: '50000',
          itemIds: liveSettlement.openItemIds,
        }
      : { method: 'CASH', amount: '12000', tenderedAmount: '50000', itemIds: [42] };

  // The cart screen. Unlike POST /api/orders this route is READ-ONLY, so the
  // generator may call it: it prices a real nota's lines without writing one.
  // Building the body from a seeded nota means the services are ones this
  // branch actually sells, instead of hand-written ids that may be retired.
  //
  // The source is a nota that CONTAINS a LOAD line, not necessarily the nota the
  // settlement example uses: only a LOAD line can carry the member reward, so a
  // cart without one documents discountAmount 0.00 on every line whatever member
  // it belongs to. Two different samples on purpose — one shows a cut, the other
  // shows a half-paid nota.
  const loadNota = (notaScan.json?.data || []).find((row) =>
    (row.items || []).some((line) => line.unitType === 'LOAD')
  );
  const cartSource = loadNota ?? order.json?.data;
  const previewBody = cartSource?.items?.length
    ? {
        customerId: cartSource.customerId ?? null,
        customerName: cartSource.customerName,
        items: cartSource.items.map((i) => ({ serviceId: i.serviceId, qty: i.qty })),
      }
    : null;
  const notaPreview = previewBody
    ? await api('POST', '/api/orders/preview', { token, branchId: orderBranch.id, body: previewBody })
    : null;
  if (previewBody && notaPreview?.status !== 200) {
    console.error('PREVIEW CAPTURE FAILED:', notaPreview?.status, JSON.stringify(notaPreview?.json).slice(0, 300));
  }

  // The plain cart above usually belongs to a NON-member, so every line comes
  // back with discountAmount 0.00 — and that is exactly how the till learned the
  // wrong arithmetic: it never saw a line where `subtotal` and `netAmount`
  // differ, so printing `subtotal` next to `discountAmount` and subtracting the
  // two looked right while the server had already taken the cut once. Price a
  // MEMBER cart that still has a LOAD reward, so the documented example carries
  // a real cut on a real line. Read-only, same as the plain capture.
  let previewExample = notaPreview;
  let previewExampleBody = previewBody;
  let previewDiscounted = null;
  const loadLine = (notaPreview?.json?.data?.items || []).find((i) => i.unitType === 'LOAD');

  // The reward only prices while the settings policy is ACTIVE, and the shipped
  // default is INACTIVE — loadPromo.test.ts even restores is_active=0 when it is
  // done with its own fixture. So a dev database that just ran the suite
  // documents discountAmount 0.00 on every line and a contract in which
  // `subtotal` always equals `netAmount`: the exact blind spot that produced the
  // double discount bug. Enable the policy for the capture, then put the row
  // back in a finally so the run leaves the settings as it found them.
  const promoBefore = await api('GET', '/api/load-promo-settings', { token });
  const promoRow = promoBefore.json?.data;

  const sweepMemberCut = async () => {
    if (!loadLine) return null;
    const memberList = await api('GET', '/api/customers?limit=50', { token, branchId: orderBranch.id });
    const members = (memberList.json?.data || []).filter((c) => c.isMember === true).slice(0, 20);
    for (const member of members) {
      const promo = await api('GET', `/api/customers/${member.id}/load-promo`, {
        token,
        branchId: orderBranch.id,
      });
      if (!(promo.json?.data?.rewardsAvailable > 0)) continue;
      const cartBody = {
        customerId: member.id,
        items: [{ serviceId: loadLine.serviceId, qty: '1' }],
      };
      const cart = await api('POST', '/api/orders/preview', {
        token,
        branchId: orderBranch.id,
        body: cartBody,
      });
      const carriesCut = (cart.json?.data?.items || []).some((i) => Number(i.discountAmount) > 0);
      if (!carriesCut) continue;
      console.log(
        'preview example: member',
        member.id,
        'discount',
        cart.json.data.discount,
        'total',
        cart.json.data.total,
      );
      return { cart, cartBody };
    }
    return null;
  };

  let cut = await sweepMemberCut();
  if (!cut && promoRow?.isActive === false) {
    const enabled = await api('PUT', '/api/load-promo-settings', { token, body: { isActive: true } });
    if (enabled.status !== 200) {
      console.error('PROMO POLICY ENABLE FAILED:', enabled.status, JSON.stringify(enabled.json).slice(0, 200));
    }
    try {
      cut = await sweepMemberCut();
    } finally {
      const restored = await api('PUT', '/api/load-promo-settings', {
        token,
        body: {
          isActive: false,
          paidLoadsBefore: promoRow.paidLoadsBefore,
          rewardAmount: promoRow.rewardAmount,
        },
      });
      if (restored.status !== 200) {
        console.error('PROMO POLICY RESTORE FAILED:', restored.status, JSON.stringify(restored.json).slice(0, 200));
      }
    }
  }
  if (cut) {
    previewDiscounted = cut.cart;
    previewExample = cut.cart;
    previewExampleBody = cut.cartBody;
  }
  if (notaPreview && !previewDiscounted) {
    console.warn(
      'PREVIEW EXAMPLE HAS NO DISCOUNTED LINE: no member of this branch holds a LOAD reward, so the documented cart never shows subtotal != netAmount.',
    );
  }
  const receivables = await api('GET', '/api/receivables', { token, branchId: branch.id });
  const voidReqs = await api('GET', '/api/void-requests', { token, branchId: branch.id });
  // The expense screen has to show BOTH kinds a client must render, so it is
  // captured against a branch that actually has rows. The central branch is
  // empty, and an empty `data: []` would have hidden the new `kind` / `items`
  // fields from the contract entirely.
  let expenseBranch = branch;
  let expenses = { status: 404, json: { data: [] } };
  for (const b of branches.json.data || []) {
    const e = await api('GET', '/api/expenses?limit=5', { token, branchId: b.id });
    if (e.json?.data?.length) { expenses = e; expenseBranch = b; break; }
  }
  console.log('expense branch:', expenseBranch?.id, (expenses.json?.data || []).length, 'expense(s)');
  // GET /reports/shift-recap is computed LIVE from (date, shiftTemplateId). A
  // bare call carries neither and answers 400 — which is how this screen ended
  // up documenting an ERROR as its only example, forcing the client to guess the
  // success shape. The only honest sample is the pair a real nota was written
  // with: `orders.shift_id` IS the shift TEMPLATE id, so (businessDate, shiftId)
  // of a captured nota is exactly what the recap expects.
  const recapOrder = orders.json?.data?.[0];
  if (!recapOrder?.businessDate || !recapOrder?.shiftId) {
    console.error(
      'SHIFT RECAP NEEDS A SEEDED NOTA: first order carries no businessDate/shiftId.',
    );
    process.exit(1);
  }
  const recapQuery = `?date=${recapOrder.businessDate}&shiftTemplateId=${recapOrder.shiftId}`;
  const recap = await api('GET', `/api/reports/shift-recap${recapQuery}`, {
    token,
    branchId: orderBranch.id,
  });
  if (recap.status !== 200) {
    console.error(
      'SHIFT RECAP CAPTURE FAILED:',
      recap.status,
      JSON.stringify(recap.json).slice(0, 300),
    );
    process.exit(1);
  }
  // Same shift, no X-Branch-Id: the summary reports branchId/branchName null
  // while every per-cashier row keeps the template's own branch. The two shapes
  // differ, so the branch-scoped sample cannot stand in for the consolidated one.
  const recapAll = await api('GET', `/api/reports/shift-recap${recapQuery}`, { token });
  if (recapAll.status !== 200) {
    console.error(
      'CONSOLIDATED SHIFT RECAP CAPTURE FAILED:',
      recapAll.status,
      JSON.stringify(recapAll.json).slice(0, 300),
    );
    process.exit(1);
  }
  console.log(
    'shift recap:', recapOrder.businessDate, 'shift', recapOrder.shiftId,
    '| cashiers:', (recap.json?.data?.perCashier || []).length,
  );
  const closures = await api('GET', '/api/shift-closures', { token, branchId: branch.id });
  const stockItems = await api('GET', '/api/reports/stock-items', { token, branchId: branch.id });
  // The stock history screens need a range that actually MOVED. A fixed calendar
  // window can be empty on a seeded database, and an empty `items: []` would hide
  // the whole row shape from the contract. So the sample day is the day of the
  // newest movement in the first branch that has one.
  let movementBranch = branch;
  let movementSample = { status: 404, json: { data: [] } };
  for (const b of branches.json.data || []) {
    const m = await api('GET', '/api/branch-stocks/movements?limit=1', { token, branchId: b.id });
    if (m.json?.data?.length) { movementSample = m; movementBranch = b; break; }
  }
  // `createdAt` is an ISO instant in UTC. Slicing it would name the UTC day, and a
  // movement at 2026-12-07T20:00Z belongs to the Jakarta day 2026-12-08 — the
  // drill-down for the sliced day would then come back empty. Shift to +07:00
  // before taking the date part.
  const newestMovementAt = movementSample.json?.data?.[0]?.createdAt;
  const movementDay = newestMovementAt
    ? new Date(new Date(newestMovementAt).getTime() + 7 * 3600 * 1000).toISOString().slice(0, 10)
    : '2026-12-01';
  const movementRange = { from: movementDay, to: movementDay };
  // The drill-down screen must document the FILTERED call it actually shows
  // (`from`/`to`/`limit`), not the bare `limit=1` probe used to pick the day.
  const movementDrilldown = await api(
    'GET',
    `/api/branch-stocks/movements?from=${movementRange.from}&to=${movementRange.to}&limit=3`,
    { token, branchId: movementBranch.id },
  );
  const stockMovementReport = await api(
    'GET',
    `/api/reports/stock-movements?from=${movementRange.from}&to=${movementRange.to}`,
    { token, branchId: movementBranch.id },
  );
  // Consolidated sample: same window, no X-Branch-Id. It has to be captured
  // separately because its row shape differs (branchId/branchName per row,
  // data.branchId null) and the branch-scoped sample cannot stand in for it.
  const stockMovementReportAll = await api(
    'GET',
    `/api/reports/stock-movements?from=${movementRange.from}&to=${movementRange.to}`,
    { token },
  );
  console.log('movement branch:', movementBranch?.id, (stockMovementReport.json?.data?.items || []).length, 'card(s) on', movementDay,
    '| consolidated:', (stockMovementReportAll.json?.data?.items || []).length);
  // The per-nota report needs a range that actually HAS notas, so it is captured
  // against `orderBranch` (the first branch that returned orders) rather than the
  // central branch, which is empty.
  const txRange = { from: '2026-12-02', to: '2026-12-04' };
  const shiftRecapRows = await api(
    'GET',
    `/api/reports/shift-recap-rows?from=${txRange.from}&to=${txRange.to}`,
    { token, branchId: orderBranch.id },
  );
  // The contract is only useful if it shows BOTH states a client has to render:
  // a live nota and a voided one. Take one of each instead of the first N, which
  // on the seeded range would have been three identical live rows.
  const txBody = shiftRecapRows.json?.data || {};
  const txSamples = [
    (txBody.transactions || []).find((tx) => !tx.voided),
    (txBody.transactions || []).find((tx) => tx.voided),
  ].filter(Boolean);
  const shiftRecapRowsDoc = { ...shiftRecapRows.json, data: { ...txBody, transactions: txSamples } };
  // The dashboard screen is the one payload that nests deepest: buckets -> segments.
  // Two buckets are captured on purpose — the first carries money, the second is
  // all zeros, which is the zero-fill a stacked bar chart depends on.
  const dashboardRange = { from: '2026-12-02', to: '2026-12-15' };
  const dashboard = await api(
    'GET',
    `/api/reports/transaction-dashboard?from=${dashboardRange.from}&to=${dashboardRange.to}`,
    { token, branchId: orderBranch.id },
  );
  const priceHistories = await api('GET', '/api/price-histories', { token, branchId: branch.id });
  const loyalty = customers.json?.data?.[0]
    ? await api('GET', `/api/customers/${customers.json.data[0].id}/loyalty`, { token, branchId: customerBranch.id })
    : null;
  // Wave 13 — LOAD promo. The member screen must be captured on a MEMBER,
  // because a non-member answers a zeroed block that would document the wrong
  // shape. Fall back to the first customer when this branch has no member yet
  // (the sample is then the "not enrolled" answer, which is a real response too).
  const loadPromoSettings = await api('GET', '/api/load-promo-settings', { token });
  const loadPromoCustomer =
    (customers.json?.data || []).find((c) => c.isMember === true) || customers.json?.data?.[0] || null;
  const loadPromoMember = loadPromoCustomer
    ? await api('GET', `/api/customers/${loadPromoCustomer.id}/load-promo`, {
        token,
        branchId: customerBranch.id,
      })
    : null;
  const custList = customers; // captured from customerBranch above
  const custToken = { token, branchId: customerBranch.id };

  // ---- the membership door, REPLAYED ----
  // `DELETE /api/customers/:id/membership` removes the MEMBERSHIP and keeps the
  // customer row, so the sample must NOT be a real member: demoting one would
  // edit the very dev data this document describes, and the answer would be a
  // 409 the moment that member holds a reward. A throwaway member with no nota
  // holds nothing redeemable — exactly the state the guard lets through without
  // `?force=true` — so the replay documents the ordinary 200. The fixture row is
  // removed in the cleanup block at the end of this script.
  let custMemberRequest = null;
  let custMemberRetire = { status: 0, json: { note: 'membership fixture could not be created' } };
  let custMemberId = null;
  try {
    custMemberRequest = {
      body: { name: '<customer name>', phone: '<08xx phone>', isMember: true },
    };
    const createdMember = await api('POST', '/api/customers', {
      token,
      branchId: customerBranch.id,
      // A FIXED name, not a stamped one: the response is published in the
      // document, and a name that changes on every run makes the file churn on
      // every regeneration — a diff nobody reads. The cleanup deletes every
      // no-nota row with this name, so a crashed run cannot accumulate them.
      body: { name: 'Contract Member', isMember: true },
    });
    custMemberId = createdMember.json?.data?.id ?? null;
    if (custMemberId) {
      custMemberRetire = await api('DELETE', `/api/customers/${custMemberId}/membership`, {
        token,
        branchId: customerBranch.id,
      });
    } else {
      console.warn('membership fixture create failed:', createdMember.status);
    }
  } catch (err) {
    console.warn('membership fixture skipped:', err.message);
  }
  console.log('membership retire replay:', custMemberRetire.status, 'customerId', custMemberId);

  /**
   * The membership fixture is a REAL row carrying a REAL code, so `trim` treats
   * it as reference data and publishes its auto-increment id verbatim — and that
   * id is different on every run, which rewrites the document every time. Pin it
   * to 1, the value every other fixture id gets. The CODE is left alone on
   * purpose: it is allocated deterministically (the row is deleted again, so the
   * branch's MAX suffix returns to where it was) and it is the field that proves
   * the code is NOT recycled to a different person.
   */
  const custMemberPublished = custMemberRetire.json?.data?.customer
    ? {
        ...custMemberRetire.json,
        data: {
          ...custMemberRetire.json.data,
          customer: { ...custMemberRetire.json.data.customer, id: 1 },
        },
      }
    : custMemberRetire.json;

  // ---- the archive door, REPLAYED ----
  // `DELETE /api/services/:id` is a SOFT delete: it stamps `archived_at` and
  // keeps the row, because six foreign keys point at `services` (order_items,
  // branch_service_prices, price_histories, stock_movements, branch_stocks,
  // expense_items) — every historical nota line has to keep resolving.
  //
  // The sample is a REAL catalogue service WITH nota history, not a throwaway
  // fixture: a synthetic row with `usage.notaLines: 0` would document the shape
  // while contradicting the very note that says history survives. Archiving a
  // live dev service for the duration of one capture is safe because the
  // cleanup block at the end of this script puts it back — the API exposes no
  // restore route (archive is terminal for a client), but the column is only a
  // timestamp and this generator talks to the database directly.
  let svcArchive = { status: 0, json: { note: 'archive sample could not be archived' } };

  // layanan_create replay: an ITEM service with initialStock lines, so the
  // screen documents the create-only opening-stock path with a REAL response.
  // The fixture is dropped before AND after (idempotency: a row left by a
  // crashed run would 409 the code-unique create on the next run), and the
  // branch_stocks/stock_movements rows go with it — they are fixture noise too.
  let svcCreate = { status: 0, json: { note: 'create sample failed' } };
  const SVC_INITIAL_CODE = 'SVC-API-INITIAL';
  try {
    const { prisma: prismaDirect } = require('../dist/config/database');
    await prismaDirect.branchStock.deleteMany({
      where: { service: { code: SVC_INITIAL_CODE } },
    });
    await prismaDirect.stockMovement.deleteMany({
      where: { service: { code: SVC_INITIAL_CODE } },
    });
    await prismaDirect.service.deleteMany({ where: { code: SVC_INITIAL_CODE } });
  } catch (err) {
    console.warn('layanan_create pre-clean skipped:', err.message);
  }
  try {
    svcCreate = await api('POST', '/api/services', {
      token,
      branchId: branch.id,
      body: {
        code: SVC_INITIAL_CODE,
        name: 'Pengharum Api (contoh)',
        unitType: 'SASET',
        category: 'ITEM',
        price: 3000,
        minStock: 5,
        initialStock: [{ branchId: branch.id, quantity: 24 }],
      },
    });
    if (svcCreate.status !== 201) {
      console.error('LAYANAN_CREATE CAPTURE FAILED:', svcCreate.status, JSON.stringify(svcCreate.json).slice(0, 300));
      process.exit(1);
    }
    // The fixture MINTS the row (per-run id, per-run movement ids), and its code
    // is not a seeded reference, so `trim` would keep the real id — the exact
    // drift the membership-retirement screen hit. Publish a stable projection:
    // same keys, same types, placeholder id and code.
    svcCreate = {
      ...svcCreate,
      json: {
        ...svcCreate.json,
        data: {
          ...svcCreate.json.data,
          service: { ...svcCreate.json.data.service, id: 1, code: 'SVC-<code>' },
          initialStock: (svcCreate.json.data.initialStock || []).map((line) => ({
            ...line,
            branchStockId: 1,
            movementId: 1,
          })),
        },
      },
    };
  } catch (err) {
    console.warn('layanan_create capture skipped:', err.message);
  }
  let svcArchivedList = { status: 0, json: { data: [] } };
  let svcArchiveId = null;
  let svcArchiveCode = null;
  try {
    const archiveTarget =
      (servicesAll.json?.data ?? []).find((row) => row.code === 'EXPRESS-CK') ??
      (servicesAll.json?.data ?? []).find((row) => row.isActive === true) ??
      null;
    if (archiveTarget) {
      svcArchiveId = archiveTarget.id;
      svcArchiveCode = archiveTarget.code;
      svcArchive = await api('DELETE', `/api/services/${archiveTarget.id}`, { token });
      // Captured WHILE the row is archived, otherwise the trash screen would
      // document an empty list and the client could not tell what an archived
      // row even looks like.
      svcArchivedList = await api('GET', '/api/services?includeArchived=true&limit=50', {
        token,
      });
    } else {
      console.warn('archive sample skipped: no active service to archive');
    }
  } catch (err) {
    console.warn('archive sample skipped:', err.message);
  }
  console.log('archive replay:', svcArchive.status, 'serviceId', svcArchiveId, svcArchiveCode);

  /**
   * The archived-list sample is trimmed to the row this run archived, so the
   * example never depends on which other rows happen to sit in the trash. The
   * `archivedAt` instant is pinned by `stabilize` (every `*At` ISO instant is),
   * so two runs produce byte-identical documents.
   */
  const svcArchivedPublished = {
    ...svcArchivedList.json,
    data: [
      (svcArchivedList.json?.data ?? []).find((row) => row.id === svcArchiveId) ?? {
        note: 'no archived row in this run',
      },
    ],
  };

  // ---- the users directory + the `employeeId` door, REPLAYED ----
  // The contract has to document POST /api/users with employeeId, because that
  // is the door the Android "buat akun" screen uses. A hand-written example
  // would drift, so this creates a throwaway employee, binds a real login to it
  // and captures the actual 201 — then deletes both rows. Without the cleanup
  // every run would leave a fake person on the dev database.
  const usersList = await api('GET', '/api/users', { token, branchId: branch.id });
  const kasirRole =
    (roles.json?.data || []).find((r) => r.name === 'KASIR') ||
    (roles.json?.data || []).find((r) => !r.isSuper);

  const stamp = Date.now().toString(36);
  const doorEmail = `contract.users.${stamp}@example.com`;
  // The LOGIN identity for the users-door fixture. No '@': the client must be
  // able to tell a username from an email at the login screen.
  const doorUsername = `contractuser${stamp}`;
  // `users.phone` is UNIQUE, so the fixture employee needs its own number.
  const doorPhone = `0812${String(Date.now()).slice(-8)}`;

  let usersDoorRequest = null;
  let usersDoor = { status: 0, json: { note: 'employee fixture could not be created' } };
  let doorEmployeeId = null;

  // Second fixture: an employee provisioned WITH its login in one call. Two
  // fixtures, not one, because the payroll list has to demonstrate BOTH states
  // of the derived link — `hasAccount: true` on this row and `hasAccount: false`
  // on the row above — and a single fixture can only show one of them.
  const acctEmail = `contract.empacct.${stamp}@example.com`;
  const acctUsername = `contractkasir${stamp}`;
  const acctPhone = `0813${String(Date.now()).slice(-8)}`;
  let empWithAccount = { status: 0, json: { note: 'employee+account fixture could not be created' } };
  let empWithAccountRequest = null;
  let acctEmployeeId = null;
  // Third fixture: an employee with NO login at all. The two above both end up
  // with one (the users door binds a login to the first), so without this the
  // payroll list could only ever demonstrate `hasAccount: true`. Default sort is
  // `name` ascending, so this one is named to land first and the two sampled
  // rows differ in exactly the boolean the client branches on.
  let empNoAccountId = null;
  // Declared here, assigned inside the try below — once all three fixtures exist
  // and BEFORE the `finally` deletes them.
  let employees = { status: 0, json: { note: 'employee fixtures could not be created' } };
  let empPasswordReset = { status: 0, json: { note: 'password-reset replay could not run' } };
  let authChangePassword = { status: 0, json: { note: 'change-password replay could not run' } };
  let empStatus = { status: 0, json: { note: 'status replay could not run' } };
  let empListRetired = { status: 0, json: { note: 'retired-only list replay could not run' } };
  let empDelete = { status: 0, json: { note: 'delete replay could not run' } };

  try {
    const emp = await api('POST', '/api/employees', {
      token,
      branchId: branch.id,
      body: {
        code: `EMP-API-${stamp.toUpperCase()}`,
        name: 'Karyawan Contoh Kontrak',
        phone: doorPhone,
        position: 'Kasir',
      },
    });
    doorEmployeeId = emp.json?.data?.id ?? null;

    if (doorEmployeeId) {
      // NO name, NO phone, NO branchId: the employee supplies all three. That is
      // exactly the shape the mobile screen sends.
      usersDoorRequest = {
        header: { Authorization: 'Bearer <token>' },
        body: {
          username: doorUsername,
          email: doorEmail,
          roleId: kasirRole?.id,
          employeeId: doorEmployeeId,
        },
      };
      usersDoor = await api('POST', '/api/users', { token, body: usersDoorRequest.body });
    }

    // Replayed, not hand-written: `pegawai_create_with_account` used to carry a
    // typed-out 201 that nothing ever produced, so a change to the combined body
    // could not show up in the contract. `password` is omitted on purpose — that
    // is the path that makes the server generate a temporary password.
    empWithAccountRequest = {
      header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
      body: {
        code: `EMP-ACCT-${stamp.toUpperCase()}`,
        name: 'Rina Kasir Kontrak',
        phone: acctPhone,
        position: 'Kasir',
        // `username`, never `email`: the account block is STRICT and answers 400
        // on an `email` key, because one account must not be addressable two ways.
        account: { username: acctUsername, roleId: kasirRole?.id },
      },
    };
    empWithAccount = await api('POST', '/api/employees', {
      token,
      branchId: branch.id,
      body: empWithAccountRequest.body,
    });
    acctEmployeeId = empWithAccount.json?.data?.employee?.id ?? null;

    const empNoAccount = await api('POST', '/api/employees', {
      token,
      branchId: branch.id,
      body: { code: `EMP-NOACC-${stamp.toUpperCase()}`, name: 'Ahmad Tanpa Akun', position: 'Helper' },
    });
    empNoAccountId = empNoAccount.json?.data?.id ?? null;

    // The list is captured AFTER the status flip below, not here: the default
    // page now carries every status, and a sample taken while both fixtures are
    // still ACTIVE would not show that. See the flip block.

    // ---- the lifecycle routes, REPLAYED against the same fixtures ----
    // Every one of these returns a body the client has to parse, and a typed-out
    // example is exactly the kind of thing that drifts. Order matters: the list
    // above must be captured BEFORE the delete, and the reset runs on the
    // employee that has a login (the one without returns 404).
    if (acctEmployeeId) {
      empPasswordReset = await api('PUT', `/api/employees/${acctEmployeeId}/password`, {
        token,
        branchId: branch.id,
        body: {},
      });

      // The empty-body reset sets the password to the USERNAME, which is exactly
      // what lets this replay continue: log in as that account with the username
      // as its password, then rotate it through the self-service door. Replayed,
      // never typed out — the two password doors are the part of this contract
      // most likely to drift apart.
      const selfLogin = await api('POST', '/api/auth/login', {
        body: { username: acctUsername, password: acctUsername },
      });
      if (selfLogin.json?.data?.token) {
        authChangePassword = await api('POST', '/api/auth/change-password', {
          token: selfLogin.json.data.token,
          body: { currentPassword: acctUsername, newPassword: 'Contract!Passw0rd' },
        });
      } else {
        authChangePassword = selfLogin;
      }
    }

    if (empNoAccountId) {
      // No login on this row, so flipping it touches nothing that can sign in.
      empStatus = await api('PATCH', `/api/employees/${empNoAccountId}/status`, {
        token,
        branchId: branch.id,
        body: { status: 'INACTIVE' },
      });

      // Captured HERE, between the flip and the delete, so the page really does
      // hold one INACTIVE row next to the ACTIVE ones — the only state that
      // proves the default list carries both. `limit=100` so both fixtures land
      // on the same page as the seeded staff.
      employees = await api('GET', '/api/employees?limit=100', { token, branchId: branch.id });

      // The narrowing form, for a screen that wants the retired subset only.
      empListRetired = await api('GET', '/api/employees?status=INACTIVE&limit=100', {
        token,
        branchId: branch.id,
      });

      // Deleted LAST: a row that never worked a shift is the only deletable case
      // (anything with history answers 409), and this fixture is exactly that.
      empDelete = await api('DELETE', `/api/employees/${empNoAccountId}`, {
        token,
        branchId: branch.id,
      });
    }
  } finally {
    try {
      // Prisma 7 has no built-in connector: the client needs a driver adapter,
      // built the same way src/config/database.ts builds it (a mariadb pool
      // object, because MySQL 8's caching_sha2_password needs
      // allowPublicKeyRetrieval and a DSN string cannot carry that flag).
      const { PrismaClient } = require('@prisma/client');
      const { PrismaMariaDb } = require('@prisma/adapter-mariadb');
      const url = new URL(process.env.DATABASE_URL);
      const db = new PrismaClient({
        adapter: new PrismaMariaDb({
          host: url.hostname,
          port: Number(url.port || 3306),
          user: decodeURIComponent(url.username),
          password: decodeURIComponent(url.password),
          database: url.pathname.replace(/^\//, ''),
          allowPublicKeyRetrieval: true,
          connectionLimit: 2,
        }),
      });
      // Match on USERNAME as well as email: the employee+account door creates
      // the login with a username and NO email, so an email-only filter matched
      // nothing and every regeneration left an ACTIVE `contractkasir*` account
      // behind in the database.
      await db.user.deleteMany({
        where: {
          OR: [
            { username: { in: [doorUsername, acctUsername] } },
            { email: { in: [doorEmail, acctEmail] } },
          ],
        },
      });
      if (doorEmployeeId) await db.employee.deleteMany({ where: { id: doorEmployeeId } });
      if (acctEmployeeId) await db.employee.deleteMany({ where: { id: acctEmployeeId } });
      if (empNoAccountId) await db.employee.deleteMany({ where: { id: empNoAccountId } });
      // Put the archived sample service back FIRST: everything below is other
      // cleanup, and a failure there must not leave a live catalogue row in the
      // trash. Two columns were written by the archive route — `archived_at`
      // (the state) and `is_active` (the belt to its braces) — so both are
      // restored. `is_active` goes back to 1 because the sample is picked from
      // the ACTIVE page; nothing else in this script touches this row.
      if (svcArchiveId) {
        await db.service.update({
          where: { id: svcArchiveId },
          data: { archivedAt: null, archivedBy: null, isActive: true },
        });
      }
      // The layanan_create fixture: shelf row, movement rows, then the service
      // itself (RESTRICT FKs, so the children first). Same match-by-code as the
      // pre-clean, so a crashed run cannot 409 the next one.
      await db.branchStock.deleteMany({ where: { service: { code: 'SVC-API-INITIAL' } } });
      await db.stockMovement.deleteMany({ where: { service: { code: 'SVC-API-INITIAL' } } });
      await db.service.deleteMany({ where: { code: 'SVC-API-INITIAL' } });
      // The membership fixture is a CUSTOMER, and this is the one place a
      // customer row may be removed: it was minted by this run, it has no nota,
      // and leaving it behind would put a fake person in the branch's customer
      // list on every regeneration. Matched by NAME as well as id so a run that
      // crashed between the create and the retire does not leave a stray row
      // behind — and `orders: none` keeps that sweep honest, because a fixture
      // that somehow acquired a nota is history, not garbage.
      if (custMemberId) await db.customer.deleteMany({ where: { id: custMemberId } });
      await db.customer.deleteMany({
        where: { name: 'Contract Member', orders: { none: {} } },
      });
      await db.$disconnect();
    } catch (err) {
      // A dirty dev database must not stop the contract from being written.
      console.warn('users-door cleanup skipped:', err.message);
    }
  }
  console.log('users door replay:', usersDoor.status, 'employeeId', doorEmployeeId);
  console.log('employee+account replay:', empWithAccount.status, 'employeeId', acctEmployeeId);

  const contract = {
    'API CONTRACT FOR MOBILE': {
      '_conventions': {
        base_url: BASE + '/api',
        auth: 'Authorization: Bearer <token> on every endpoint except login/refresh',
        token_source: 'POST /api/auth/login -> data.token (in the JSON BODY, not a cookie)',
        branch_profile: 'ALL-scope users (owner) send header X-Branch-Id: <id> to pick a branch; branch users are scoped automatically; ALL-scope users OMIT X-Branch-Id -> consolidated view across every branch (lists + reports, rows carry branchId); X-Branch-Id drills into one branch; WRITE endpoints still require an explicit branch',
        envelope_success: { success: true, message: 'string', data: 'object|list', meta: 'optional {page,limit,total,totalPages}' },
        envelope_error: { success: false, error: { code: 'VALIDATION_ERROR|UNAUTHORIZED|FORBIDDEN|NOT_FOUND|CONFLICT', message: 'human readable' } },
        money: 'decimal string, e.g. "8000" or "6000.5" — never a JS float',
        qty: 'KG may be fractional ("2.5"); ITEM/COIN/SASET/LOAD/JERIGEN must be whole numbers',
        status_codes: { 400: 'validation', 401: 'auth', 403: 'permission', 404: 'not found or cross-branch', 409: 'conflict' },
      },

      /**
       * `username` FIRST, `email` still accepted for accounts created before the
       * username migration. Both are shown so the Android client does not have to
       * guess which one this build wants: send `username`, fall back to `email`
       * only for a legacy account. When both are present the server uses
       * `username` and ignores `email`.
       */
      login: {
        ...screen('/api/auth/login', 'POST', { body: { username: '<username>', password: '<password>' } }, login.json),
        notes: 'Body is { username, password }. `email` is still accepted and means the same thing, for accounts provisioned before usernames existed; when BOTH are sent, `username` wins and `email` is ignored. A wrong username and a wrong password are the same 401 — the server never says which one was wrong. data.token is a 24-HOUR JWT carried in the Authorization header `Authorization: Bearer <token>`; it is in the JSON body, not a cookie. data.user.username is the identity to display; data.user.email may be null for a staff account.',
      },

      me: screen('/api/auth/me', 'GET', { header: { Authorization: 'Bearer <token>' } }, me.json),

      /**
       * The cashier's OWN password door. Distinct from `pegawai_reset_password`:
       * that one is an operator resetting someone else and needs `employees`
       * canUpdate; this one needs nothing but a session and the current password.
       */
      auth_change_password: {
        url: BASE + '/api/auth/change-password',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <token>' },
          body: { currentPassword: '<password>', newPassword: '<password>' },
        },
        response: trim(authChangePassword.json),
        notes: 'Body is { currentPassword, newPassword }. NO MENU PERMISSION IS REQUIRED — any logged-in account may change its OWN password; there is no id in the body, the account is taken from the session. newPassword is 8-72 characters (400 below 8, and 400 when it is IDENTICAL to currentPassword). A wrong currentPassword is 401 "Current password is incorrect" — named, not generic, because the caller already holds a valid session for this account. The response returns a FRESH { token, refreshToken } pair because token_version is bumped in the same write: the token this request arrived on is DEAD immediately (a following GET /api/auth/me with it answers 401) and every other device is signed out, so the client MUST replace its stored token with data.token. The refresh token is rotated too. Use this for the profile screen; use PUT /api/employees/:id/password only when an OPERATOR resets someone else.',
      },

      auth_refresh: {
        url: BASE + '/api/auth/refresh',
        method: 'POST',
        request: { body: { refreshToken: '<refresh-token>' } },
        response: { success: true, message: 'Access token refreshed', data: { token: '<token>' } },
        notes: 'Body is { refreshToken } — the string login handed back. Response data is { token } only: a NEW ACCESS token (24 hours) and nothing else. The refresh token is NOT rotated, so keep the same one until it expires (7 days) — but it IS overwritten on every login, because users.refresh_token holds one value per account: signing in on a second device silently revokes the first device refresh token (401 "Refresh token has been revoked"), so the old device keeps working until its 24-hour access token runs out and then has to log in again. Also 401 when the token is malformed or expired, and when the account is no longer ACTIVE. No Authorization header is needed — the refresh token IS the credential.',
      },

      auth_logout: {
        url: BASE + '/api/auth/logout',
        method: 'POST',
        request: { header: { Authorization: 'Bearer <token>' } },
        response: { success: true, message: 'Logout successful', data: null },
        notes: 'No body — the session identifies itself. Clears the stored refresh token AND bumps token_version, which kills the access token that made this call as well: any request after logout answers 401, including the one the client was about to retry. The httpOnly session cookie is cleared too. Requires a valid session, so a 401 here means the client was already logged out — treat it as success on the logout screen instead of surfacing an error. The app must still drop its local token: nothing about a stored JWT changes server-side, it just stops being accepted.',
      },

      roles: screen('/api/roles', 'GET', { header: { Authorization: 'Bearer <token>' } }, roles.json),

      pegawai: {
        url: BASE + '/api/employees',
        method: 'GET',
        request: trim({ header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }),
        response: trim(employees.json, 0, 2),
        notes: 'Branch-scoped list (X-Branch-Id; a BRANCH caller is pinned to its own branch). Every row carries the DERIVED login link, which is NOT a column on employees — it is read from users.employee_id in one extra query for the whole page: hasAccount (boolean), accountId (users.id or null), accountUsername (users.username or null), accountEmail (users.email or null — NULL on a staff account is normal, not a bug). Use hasAccount to decide whether the row offers the create-login action or the manage-login action; never infer it from the name/phone, which also live on standalone accounts. GET /api/employees/:id returns the same four fields. EVERY STATUS IS RETURNED: ACTIVE and INACTIVE employees both appear, and the sample above was replayed with one of each, because a person leaves by PATCH /:id/status and is never deleted (DELETE answers 409 once the linked login has history). Render status from the row — never assume every row is ACTIVE. ?status=ACTIVE|INACTIVE|PENDING NARROWS to one value; see pegawai_status_filter. Filters: ?search= (code/name/phone/position), ?status=, ?page=&limit= (max 100).',
      },

      /**
       * The narrowing form. REPLAYED after the status flip above and before the
       * delete, so the sample contains the retired row and nothing else — proof
       * that `?status=` filters rather than just being ignored.
       */
      pegawai_status_filter: {
        url: BASE + '/api/employees',
        method: 'GET',
        request: trim({
          query: { status: 'INACTIVE', limit: 100 },
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
        }),
        response: trim(empListRetired.json, 0, 3),
        notes: 'OPTIONAL narrowing for a screen that wants one status only, e.g. an archive tab of retired staff or a cashier picker that must not offer a retired employee. The default list already carries every status, so this flag is not needed to see retired people — it is needed to EXCLUDE the others. Accepted values are ACTIVE, INACTIVE, PENDING (case-insensitive); any other value is IGNORED and the list comes back unfiltered rather than erroring, so a stale client cannot break the screen. Tenancy is unaffected: the branch is still the session branch, and ?branchId= is not a filter.',
      },

      pegawai_create: {
        url: BASE + '/api/employees',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { code: 'EMP-010', name: 'Suki Junior', phone: '<phone>', position: 'Operator', joinedAt: '2026-01-01' },
        },
        notes: 'Branch-scoped write: branchId comes from the session (a body branchId is 400 — forbiddenBranchId). ADMIN_CABANG holds canCreate/canUpdate/canDelete on this menu. code unique per branch; phone optional Indonesian-normalised; address/position optional; joinedAt must fall within [2000-01-01, today + 180 days] (UTC day precision): a hire date is a plan, so a future onboarding date is accepted, but an implausible one is a 400. WITHOUT the account block this is an employee record only — a person on the payroll who cannot log in. Response data is the bare employee row, byte-identical to what the same create returned before logins existed. Update: PUT /api/employees/:id (at least one field). Status: PATCH /api/employees/:id/status {status: ACTIVE|INACTIVE|PENDING}. Delete: DELETE /api/employees/:id — see pegawai_delete, it is refused once the login has history.',
      },

      pegawai_create_with_account: {
        url: BASE + '/api/employees',
        method: 'POST',
        request: trim(empWithAccountRequest),
        response: trim(empWithAccount.json),
        notes: 'OPT-IN login provisioning: the optional `account` block creates the employee AND its user in ONE transaction, so a rejected account leaves NO employee row behind. account is { username, password?, roleId? }. USERNAME IS THE IDENTITY: there is no account.email — sending one is a 400, not a silent drop, because an account addressable two ways is an account whose login screen cannot be written. Username rules: 3-32 chars, lowercase a-z 0-9 . _ -, must start and end alphanumeric; the server normalises case and answers 409 if it is taken. Response data is { employee, account, temporaryPassword? } — REPLAYED above, not hand-written. It omits account.password on purpose: omitting password is the path where the server generates one and returns it as temporaryPassword EXACTLY ONCE (a client MUST show it on the 201 screen; it is never returned again). Supply account.password and it is hashed and not echoed, so temporaryPassword is absent. account.roleId is optional — omitted resolves the KASIR role BY NAME; a roleId that names no role is a 500 ROLE_MISSING. account.branchId is refused (400) — the login inherits the employee branch from the session. A BRANCH-scoped caller can never grant an is_super role (403). The 201 `employee` carries hasAccount:true plus accountId/accountUsername, so a client can update its list without refetching. users.employee_id is UNIQUE: one login per employee, and POST /api/users with employeeId links one to an employee created earlier.',
      },

      /**
       * The three lifecycle routes the employee screen drives. All three are
       * REPLAYED against the throwaway fixtures above, for the same reason the
       * create is: a typed-out example is a guess that stops matching the code.
       * `:id` is ALWAYS the employee id — never the users.id — because that is
       * the id the employee list hands the client.
       */
      pegawai_status: {
        url: BASE + '/api/employees/:id/status',
        method: 'PATCH',
        request: trim({
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { status: 'INACTIVE' },
        }),
        response: trim(empStatus.json),
        notes: 'body { status: ACTIVE|INACTIVE }. Status is NOT just a payroll flag: INACTIVE also flips the linked login to INACTIVE and bumps its token_version, so a JWT minted while the person was employed stops working immediately instead of living out its 24 hours. ACTIVE turns the login back on. The employee row is never removed by this route, so history survives. A foreign-branch employee is 404, never 403.',
      },

      pegawai_reset_password: {
        url: BASE + '/api/employees/:id/password',
        method: 'PUT',
        request: trim({
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { password: '<new-password>' },
        }),
        response: trim(empPasswordReset.json),
        notes: 'Reset the login password of an employee, addressed by EMPLOYEE id — the owner holds employees.id, not users.id, which is why PUT /api/users/:id/password is the wrong door for this screen. Body is { password } (8-72 characters) or {} : EMPTY BODY means the new password IS THE ACCOUNT USERNAME — the operator can simply tell the cashier "your password is your username", which is why this route no longer mints a random string. It is returned as data.temporaryPassword EXACTLY ONCE (show it on the result screen; it is never retrievable again) and equals the username shown on the employee row as accountUsername. A generated 24-character value is used ONLY for an account with no username (a row predating the username migration). Supplied password: hashed, never echoed, and data.temporaryPassword is absent. Either way token_version is bumped, so every session issued before the reset is dead. 404 when the employee has no login at all — use POST /api/users with employeeId to create one first. The cashier can then change it themselves via auth_change_password, which needs their current password and no menu permission.',
      },

      pegawai_delete: {
        url: BASE + '/api/employees/:id',
        method: 'DELETE',
        request: trim({ header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }),
        response: trim(empDelete.json),
        notes: 'Removes the employee AND its login in one transaction. HARD delete, and deliberately narrow: if the login has recorded anything (expenses, shift closures, coin movements, void requests, price histories, service prices, loyalty settings) the server answers 409 and deletes nothing — a delete would null the audit trail, and the right action there is PATCH status INACTIVE, not a purge. So a 409 on this screen is expected behaviour, not a failure: show the operator the option to deactivate instead. Deleting an employee with no login is fine. Foreign-branch employee is 404, never 403. Guarded by canDelete on the employees menu, which ADMIN_CABANG holds.',
      },

      pegawai_update: {
        url: BASE + '/api/employees/:id',
        method: 'PUT',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { name: 'Ahmad Fauzi', phone: '<phone>', position: 'Kasir', joinedAt: '2026-11-01' },
        },
        notes: 'Partial update: send only what changed, at least one of code/name/phone/address/position/joinedAt, else 400 "At least one field must be supplied". code is unique PER BRANCH (409) and upper-cased. phone is normalised to canonical 08xx or 400. joinedAt must be a real date inside the window 2000-01-01 .. today+180 days (400 outside). This route does NOT touch the login account — renaming the payroll row does not rename users.name, and there is no status field here: use PATCH /:id/status. A foreign-branch employee is 404, never 403.',
      },

      users: {
        url: BASE + '/api/users',
        method: 'GET',
        request: trim({ header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }),
        response: trim(usersList.json),
        notes: 'Staff login directory (accounts, not payroll rows — GET /api/employees is the payroll). employeeId is the link back to the employee row and is null for a standalone account; branchId is null for a central-office account. This is the screen that answers "which employee already has a login" from the account side, while the employee list answers it from the payroll side (hasAccount).',
      },

      users_create: {
        url: BASE + '/api/users',
        method: 'POST',
        // Trimmed even though it is a REQUEST: the replayed body carries the
        // fixture's real email, and this document is git-tracked.
        request: trim(
          usersDoorRequest || { header: { Authorization: 'Bearer <token>' }, body: { username: '<username>', roleId: 4, employeeId: 1 } }
        ),
        response: trim(usersDoor.json),
        notes: 'THE EMPLOYEE IS AUTHORITATIVE FOR name AND phone when employeeId is supplied. Omit both and they are INHERITED from the payroll row (this example does exactly that); send the employee exact values and they are accepted; send a DIFFERENT value and the request is a 400 naming both values — a silent override would hide a client bug (a stale list, a wrong row in the picker). Consequence: name is OPTIONAL in the body only because of this door — with NO employeeId a missing name is still a 400 "name is required when employeeId is not supplied". branchId is also inherited from the employee (an explicit disagreeing branchId is 400); an ALL-scope caller may pass branchId: null to create a central-office account instead. username is REQUIRED and unique (409); it is the login identity, 3-32 chars lowercase a-z 0-9 . _ -, and it is what the Android login screen sends. email is OPTIONAL and may be null — a staff account does not need one. password is optional: omitted -> the server generates one and returns it as temporaryPassword EXACTLY ONCE on the 201 (show it to the operator; it is never returned again), supplied -> it is not echoed. employeeId must exist inside the caller effective branch (404, never 403) and must not already own a login (409). Response data is { user, temporaryPassword? }.',
      },

      users_reset_password: {
        url: BASE + '/api/users/:id/password',
        method: 'PUT',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { password: '<new-password>' },
        },
        notes: 'Addressed by USER id — the account screen knows users.id; the payroll screen uses PUT /api/employees/:id/password instead, which resolves the account for you. Body is { password } (8-72 characters) or {} : an EMPTY body resets the password to the account USERNAME, so the operator can say "your password is your username" out loud; a legacy row with no username gets a generated 24-character value instead. When the SERVER chose the value it comes back as data.temporaryPassword EXACTLY ONCE (show it, it is never retrievable again); a password you supplied is never echoed, and data is {}. token_version is bumped either way, so every session that user holds dies immediately. A branch admin may only reset accounts in its own branch (403).',
      },

      users_status: {
        url: BASE + '/api/users/:id/status',
        method: 'PATCH',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { status: 'INACTIVE' },
        },
        notes: 'body { status: ACTIVE|INACTIVE }. Deactivating bumps token_version, so the account is signed out of every device at once; reactivating does not restore old tokens, the user logs in again. An administrator cannot deactivate ITSELF (400 "You cannot deactivate your own account") — that would lock the operator out of the screen it is standing on. A branch admin may only act on accounts in its own branch (403). There is no DELETE for accounts: retirement is this status flip.',
      },

      branches: screen('/api/branches', 'GET', { header: { Authorization: 'Bearer <token>' } }, branches.json),

      branch_create: {
        url: BASE + '/api/branches',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: {
            code: 'BR-SIDOARJO',
            name: 'Cabang Sidoarjo',
            address: 'Jl. Raya Sidoarjo No. 12',
            phone: '<phone>',
            admin: { name: 'Rina Wati', email: '<email>', username: 'rina.sidoarjo', password: '<password>' },
          },
        },
        notes: 'Creates the outlet AND its first ADMIN_CABANG login in ONE transaction — this is the only branch route that takes an `admin` object and the only one that mints an account. code is upper-cased before storage (2-32 chars, letters/digits/dashes, must start with a letter or digit) and unique across the chain: a duplicate is 409. `isCentral` is NOT accepted — the central office is a seeded singleton, so the key is ignored and can never be set through the API. admin.email is required and unique (409); admin.username is optional (derived when omitted) and admin.password is optional: omitted -> a temporary password is generated and returned EXACTLY ONCE as data.temporaryPassword, supplied -> not echoed. Response data is { branch, admin, temporaryPassword? }. Superadmin only (is_super); a branch admin gets 403. There is no POST /api/branches without an admin — that would leave an outlet nobody can sign into.',
      },

      branch_update: {
        url: BASE + '/api/branches/:id',
        method: 'PUT',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { name: 'Cabang Sidoarjo Pusat', address: 'Jl. Raya Sidoarjo No. 14', phone: '<phone>' },
        },
        notes: 'Partial update: send only the fields that changed, at least one, else 400 "At least one field must be supplied". code, when sent, is upper-cased and must stay unique across the chain (409). `isCentral` is stripped from the payload, so this route can never promote an outlet to head office. 404 for an unknown id. Superadmin only.',
      },

      branch_status: {
        url: BASE + '/api/branches/:id/status',
        method: 'PATCH',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { status: 'INACTIVE' },
        },
        notes: 'body { status: ACTIVE|INACTIVE }. Deactivating is REFUSED with 409 while the branch still has ACTIVE users, and the message names the count — those sessions would otherwise keep pointing at a closed tenant; deactivate or move those accounts first (PATCH /api/users/:id/status). Nothing is deleted, so the outlet can be reactivated later. Superadmin only.',
      },

      // ---- kasir catalogue ----
      categories: screen('/api/categories', 'GET', { header: { Authorization: 'Bearer <token>' } }, cats.json),

      category_create: {
        url: BASE + '/api/categories',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { code: 'PARFUM', name: 'Parfum', description: 'Pewangi tambahan' },
        },
        notes: 'GLOBAL lookup list: no branch in the body and no X-Branch-Id needed. code is upper-cased and unique GLOBALLY (409 on duplicate), 1-32 chars, letters/digits/dashes, must start with a letter or digit; name is 1-120; description is optional. Superadmin only — a branch must never add to the shared catalogue, so a branch admin gets 403. There is no DELETE: retire with PATCH /:id/status.',
      },

      category_update: {
        url: BASE + '/api/categories/:id',
        method: 'PUT',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { name: 'Parfum & Pewangi' },
        },
        notes: 'Partial: at least one of code/name/description, else 400. code is re-validated and upper-cased; the uniqueness probe excludes the row being edited, so saving the form without touching the code is not a false 409. 404 for an unknown id. Superadmin only.',
      },

      category_status: {
        url: BASE + '/api/categories/:id/status',
        method: 'PATCH',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { status: 'INACTIVE' },
        },
        notes: 'body { status: ACTIVE|INACTIVE }. The ONLY retirement path — a category named by history is never deleted, and a retired category disappears from the kasir picker while old nota keep their line. Superadmin only.',
      },

      units: screen('/api/units', 'GET', { header: { Authorization: 'Bearer <token>' } }, units.json),

      unit_create: {
        url: BASE + '/api/units',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { code: 'SET', name: 'Set' },
        },
        notes: 'GLOBAL lookup list, same rules as categories: no branch, no X-Branch-Id. code is upper-cased and unique GLOBALLY (409), 1-32 chars, letters/digits/dashes; name is 1-120. Superadmin only. There is no DELETE — retire with PATCH /:id/status.',
      },

      unit_update: {
        url: BASE + '/api/units/:id',
        method: 'PUT',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { name: 'Set Lengkap' },
        },
        notes: 'Partial: at least one of code/name, else 400. The uniqueness probe excludes the row being edited. 404 for an unknown id. Superadmin only.',
      },

      unit_status: {
        url: BASE + '/api/units/:id/status',
        method: 'PATCH',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { status: 'INACTIVE' },
        },
        notes: 'body { status: ACTIVE|INACTIVE }. The ONLY retirement path for a unit. Superadmin only.',
      },

      services: {
        ...screen('/api/services', 'GET', { header: { Authorization: 'Bearer <token>' } }, services.json),
        notes: 'The catalogue, ACTIVE only — this is the kasir sell list, so an archived service is never in it. Every row carries a single `status` field: ACTIVE (sellable), INACTIVE (retired by the central office, can be switched back on with layanan_status) or ARCHIVED (deleted, see layanan_arsip). `status` is derived server-side from `isActive` + `archivedAt` so the client never has to combine two flags and guess which one wins; `isActive` is kept for older builds. An archived row can only be seen through layanan_arsip_list.',
      },

      // Same endpoint, widened. The sample row is a RETIRED service on purpose:
      // a first row from an active-only page would show `isActive: true` and
      // hide the exact case this query key exists for.
      services_include_inactive: {
        ...screen(
          '/api/services?includeInactive=true',
          'GET',
          { header: { Authorization: 'Bearer <token>' } },
          {
            ...servicesAll.json,
            data: [
              (servicesAll.json?.data ?? []).find((row) => row.isActive === false) ??
                (servicesAll.json?.data ?? [])[0],
            ].filter(Boolean),
          },
        ),
        notes: 'Default GET /api/services returns ACTIVE rows only — that is the kasir sell list. includeInactive=true (or 1) widens the SAME endpoint to ACTIVE + INACTIVE so an owner screen can show the whole catalogue, including retired services that still hold an outlet price. It does NOT bring back archived (deleted) rows — those are only reachable through includeArchived=true (see layanan_arsip_list), because a deleted service must never appear on a screen that offers to edit it. isActive=false is not a substitute for either flag: it is an exact-match filter and returns ONLY retired rows. Any value other than true/1 is ignored, and an explicit isActive filter still wins over the widening flag.',
      },

      layanan_create: {
        url: BASE + '/api/services',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: {
            code: 'SVC-API-INITIAL',
            name: 'Pengharum Api (contoh)',
            unitType: 'SASET',
            category: 'ITEM',
            price: 3000,
            minStock: 5,
            initialStock: [{ branchId: 1, quantity: 24 }],
          },
        },
        response: trim(svcCreate.json, 0, 3, 6),
        notes:
          'TWO DIFFERENT ROWS COME OUT OF THIS ONE ROUTE, decided by WHO calls it, never by the body. A CENTRAL (ALL/super) caller writes the GLOBAL catalogue: branch_id is null and the row is automatically offered to EVERY branch, with no per-branch copy and nothing to distribute. A BRANCH caller writes its OWN private line: branch_id is forced from the session, the row appears only in that branch, and no other outlet can see it, price it, toggle it or sell it (403 "belongs to another branch"). `branchId` is NEVER read from the body of the service itself — sending it is ignored, so there is no way to create a row on behalf of another branch (the branchId INSIDE initialStock lines is the one place a branch is named, and a BRANCH caller may only name its own there). The example above is a CENTRAL call with X-Branch-Id 1: the row is global, and the opening stock seeds branch 1. Required: code, name, unitType, category, price. ENUMS ARE CLOSED — unitType is one of KG | ITEM | COIN | SASET | LOAD | JERIGEN (there is no PCS), category is one of SELF_SERVICE | FULL_SERVICE | EXPRESS | ITEM; anything else is a 400, so do not invent a unit. `code` is UNIQUE ACROSS THE WHOLE TABLE, not per branch, so two branches cannot both mint the same code — a 409 "Service code is already in use" means pick another one. STOCK TRACKING IS DERIVED, NOT SENT: a service tracks stock if and only if category is ITEM, so there is no tracksStock field any more — sending it is a 400 telling you the category decides. A category flip on PUT moves the flag with it (ITEM -> non-ITEM also resets minStock, because a service with no shelf cannot have a minimum). `initialStock` (OPTIONAL, create-only, ITEM services only — 400 otherwise) seeds OPENING stock per branch in the SAME transaction: an array of { branchId, quantity } where quantity is a positive whole number; the branch must exist (400 naming it, and nothing is written — no orphan service) and a BRANCH-scoped caller may only name its OWN branch (403). Duplicate branchId lines are 400. It is NOT accepted on PUT: opening stock is a create concept, later stock arrives via stok_restock (money-free) or pengeluaran_restock_create (paid). The response is { service, initialStock[] } — service is the catalogue record, each initialStock line carries branchId, quantity, branchStockId and movementId (the OPENING stock_movements row, type OPENING, quantityBefore 0) so the shelf is verifiable without a re-fetch. A branch omitted from the array simply has no shelf row yet — the row is created lazily by the first movement, so do not pre-create zero rows. Optional: minStock, coinOut, durationMin, sortOrder, description. Same schema for everyone. `price` may be 0: a free line (complimentary service, item bundled into a package) is a real catalogue entry and the nota maths handles it — a 0-priced line adds 0 to the nota. Only a NEGATIVE price is a 400 "Service price cannot be negative", so never send -1 as a placeholder for "not decided yet".',
      },

      layanan_update: {
        url: BASE + '/api/services/:id',
        method: 'PUT',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { name: 'Cuci Sepatu Lokal v2', price: 17000 },
        },
        notes: 'A BRANCH caller may only update its OWN rows (branch_id = its branch); a global or another branch row is 403 "not owned by your branch". A base-price change is appended to price-histories. `price: 0` is accepted here too (dropping a line to free is a normal edit, and the change is still recorded in price-histories); a negative price is a 400. Deactivate: PATCH /api/services/:id/status {status: INACTIVE} — same ownership rule. That flag is GLOBAL: it retires the service for every branch, so a branch that merely does not sell it uses PATCH /api/services/prices/:serviceId/status instead (see hargaOutlet_availability). An ARCHIVED row answers 409 here: archive is a delete, and editing a deleted service would put a sellable price back on a row no picker can reach.',
      },

      layanan_status: {
        url: BASE + '/api/services/:id/status',
        method: 'PATCH',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { status: 'INACTIVE' },
        },
        notes: 'body { status: ACTIVE|INACTIVE }. This is the CENTRAL retirement flag (services.is_active) and it applies CHAIN-WIDE — it is not the per-outlet switch, which is PATCH /api/services/prices/:serviceId/status (see hargaOutlet_availability). Retiring does not touch branch overrides: an outlet keeps its own price row for a service head office retired. No superadmin gate here, so a branch admin may retire a service it OWNS; a service owned by another branch is 403 "not owned by your branch". RETIRING IS REVERSIBLE and that is what separates it from DELETE: this route flips the service back on, while layanan_arsip removes it for good. A retired service drops out of every kasir sell list while old nota keep their line. On an ARCHIVED row this answers 409 — a deleted service cannot be resurrected by flipping a flag.',
      },

      layanan_arsip: {
        ...screen('/api/services/:id', 'DELETE', { header: { Authorization: 'Bearer <token>' } }, svcArchive.json),
        notes: 'ARCHIVE IS DELETE. The verb is DELETE because, from the client side, the service is gone: it leaves every picker, it is absent from GET /api/services even with ?includeInactive=true, it is absent from the resolved price list, and any nota that tries to sell it is refused with 400 "archived (deleted)". WHAT IS NOT DELETED: the `services` row. Six foreign keys point at it (order_items, branch_service_prices, price_histories, stock_movements, branch_stocks, expense_items), all ON DELETE RESTRICT, so a physical delete would either fail with MySQL 1451 or orphan every historical nota line — and a nota is a legal document. `data.usage` reports exactly what was kept (notaLines, branchPrices, priceHistories, stockMovements, branchStocks, expenses, stockOnHand), so the confirmation dialog can say "17 nota keep this service" instead of guessing. THREE STATES, ONE FIELD: `status` is ACTIVE | INACTIVE | ARCHIVED. INACTIVE (layanan_status) is the reversible retirement; ARCHIVED is TERMINAL — there is no restore route, and PUT /:id or PATCH /:id/status on an archived row answers 409. Archiving twice is 409 "already archived". A service still holding stock (stockOnHand > 0) is refused with 409: write the stock off first, because an archived service with goods on the shelf would leave that stock unmanaged. Ownership matches every other write: a branch admin archives only rows it owns, a global or sibling row is 403 "not owned by your branch". Requires `services.canDelete`.',
      },

      layanan_arsip_list: {
        ...screen(
          '/api/services?includeArchived=true',
          'GET',
          { header: { Authorization: 'Bearer <token>' } },
          svcArchivedPublished,
        ),
        notes: 'The trash screen: the ONLY way to see archived rows. `includeArchived=true` (or 1) widens GET /api/services to include them; `includeInactive` does NOT, on purpose — an archived service is not merely inactive, it is deleted, so a screen that asks for "everything non-sellable" still must not offer a deleted service for editing. Rows here carry `status: "ARCHIVED"` and a non-null `archivedAt`, and they are read-only: PUT and PATCH /:id/status both answer 409. Read this list for audit and reporting only; nothing in it can be put back on sale. Any value other than true/1 is ignored, so a typo cannot quietly widen the catalogue.',
      },

      hargaOutlet_resolved: {
        ...screen('/api/services/prices/resolved', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, resolved.json),
        notes: 'The sell list for THIS branch: only rows that are active BOTH centrally and here, so a service the outlet switched off is absent exactly like a retired one. An ARCHIVED (deleted) service is absent from this list unconditionally — `includeInactive=true` does not bring it back, because a deleted service can never be priced or sold again. VISIBILITY IS ALSO BRANCH-SCOPED: a central catalogue row (branch_id null) appears in every branch, while a service a branch created for itself appears ONLY in that branch — never in a sibling outlet, and never even with ?includeInactive=true. `branchOwned` tells the two apart on the row itself (false = central catalogue, true = this outlet private line), so the client can label it without guessing from ids. `price` is the override when the branch holds one, else the catalogue `basePrice`. Every row still carries `isActive` (always true here), plus `globallyActive` and `disabledByBranch` so the client never has to infer which side made a row inactive. Need the hidden rows too (Harga Outlet, to review what it turned off)? Add `?includeInactive=true` — see hargaOutlet_resolved_inactive. Only an explicit `true` or `1` widens the list; any other value is ignored so a typo cannot put a disabled service back on a kasir screen.',
      },

      hargaOutlet_resolved_inactive: {
        // listLimit 2: the sample holds one row per inactive REASON, and the
        // default one-row trim would silently drop the second one — the screen
        // would then document half the rule it exists to explain.
        ...screen('/api/services/prices/resolved?includeInactive=true', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, resolvedRetiredSample, { listLimit: 2 }),
        notes: 'Same rows plus everything not sellable here, ACTIVE first, each flagged. TWO different reasons produce `isActive: false`, and the pair of flags separates them — the sample above deliberately holds one of each so the distinction is visible in data, not only in prose: `globallyActive: false` = retired by the central office (no branch can sell it, and no branch can switch it back on), `disabledByBranch: true` = THIS outlet switched it off while head office still sells it elsewhere. Gate the POS on `isActive` alone; use the other two only to EXPLAIN the row. Ownership is unchanged by this widening: a sibling branch private service never enters this list. An inactive service can still hold an override (`overridden: true`); that row is a live number, not history, so render it dimmed rather than hiding it. Re-pricing a CENTRALLY retired service is still refused with 400; toggling availability is a different route (hargaOutlet_availability).',
      },

      hargaOutlet_override_list: {
        ...screen('/api/services/prices', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, prices.json),
        notes: 'Override rows for THIS branch, each carrying its own service identity (`code`, `name`, `unitType`, `basePrice`, `isActive`) so the client never has to join against /resolved to name a row — that join is what left an override on a retired service unrenderable. `price` here is the override; `basePrice` is the catalogue price it replaces. `isActive` is the CATALOGUE flag; `branchActive` is this outlet\'s own availability for the row — a row can be `isActive: true, branchActive: false` (head office sells it, we do not).',
      },

      hargaOutlet_override_set: {
        url: BASE + '/api/services/prices',
        method: 'PUT',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id }, body: { serviceId: 1, price: '7500' } },
        notes: 'Upserts THIS branch override. Same price = no price_histories row. Branch admin only (kasir 403). A price write never changes availability: a row the outlet disabled stays disabled until hargaOutlet_availability says otherwise. A service OWNED by another branch is refused with 403 "belongs to another branch" — that line is not sellable here, so an override on it would be a live number attached to something this outlet can never ring up. `price: 0` IS ACCEPTED (a free line for this outlet only, e.g. a complimentary service); a NEGATIVE price is a 400 "price cannot be negative". Zero is a price, not a missing value — never use 0 as a stand-in for "not priced yet".',
      },

      hargaOutlet_availability: {
        url: BASE + '/api/services/prices/<serviceId>/status',
        method: 'PATCH',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { isActive: false },
        },
        response: trim(availabilitySample),
        notes: 'Switches ONE service on or off for THIS branch only — the answer to "we do not sell Bed Cover here" that does not take the service away from the other outlets. `services.is_active` (the central retirement flag) is untouched; retiring a service for the whole chain is PATCH /api/services/:id/status and stays central-office only. Body is `{ isActive: boolean }` — required, strictly boolean (a string "false" is a 400, never coerced), no other keys. The service id is in the PATH; nothing about the branch is in the body, it comes from the session or X-Branch-Id. Response is the RESOLVED row, not an echo: `isActive` is the AND of both flags, `globallyActive` is head office, `disabledByBranch` is this outlet, `branchOwned` says whether the service belongs to this branch (true) or is central catalogue (false). Turning a service off that the branch never priced creates the override row at the CATALOGUE price, so the effective price does not move; turning it on never creates a row. A CENTRALLY retired service cannot be re-enabled here (400 "retired by the central office") — ask head office. A service OWNED by another branch is refused with 403 "belongs to another branch" — only the owning branch controls its availability. A nota selling a branch-disabled service is refused with 400 "disabled for this branch", so a stale device cannot slip one through.',
      },

      priceHistories: screen('/api/price-histories?serviceId=&page=1&limit=20', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, priceHistories.json),

      promos: screen('/api/promos', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, promos.json),

      promo_create: {
        url: BASE + '/api/promos',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: {
            name: 'Diskon Cuci Kering 20%',
            type: 'PERSENTASE',
            value: 20,
            targetType: 'LAYANAN',
            targetRef: 'CK-LIPAT',
            days: ['MON', 'TUE', 'WED', 'THU', 'FRI'],
            timeStart: '08:00',
            timeEnd: '17:00',
            dateStart: '2026-12-01',
            dateEnd: '2026-12-31',
            isActive: true,
          },
        },
        notes: 'Promos are CENTRAL: no branch in the body, no X-Branch-Id. type is PERSENTASE|JUMLAH and value must be > 0, with a PERSENTASE capped at 100. targetType decides what targetRef MEANS: LAYANAN is an existing service CODE (upper-cased before the check, e.g. CK-LIPAT) and KATEGORI is an existing category NAME — a ref matching nothing is 400 at write time instead of a promo that silently never fires. name is unique (409). days is a subset of MON|TUE|WED|THU|FRI|SAT|SUN; omitted or [] means EVERY day. timeStart/timeEnd are HH:MM and must differ; dateStart/dateEnd are YYYY-MM-DD with dateEnd >= dateStart. isActive defaults to true. Superadmin only. No DELETE — retire with PATCH /:id/status.',
      },

      promo_update: {
        url: BASE + '/api/promos/:id',
        method: 'PUT',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { value: 25, timeEnd: '20:00' },
        },
        notes: 'Partial: at least one field, else 400. Validation runs on the MERGED row, not on the payload alone: the merged (type, value) pair is re-capped at 100 and the merged (targetType, targetRef) pair is re-checked for existence — so flipping type to PERSENTASE while value is 50000 is 400, and switching targetType to KATEGORI while targetRef still holds a service code is 400 too. name stays unique (409). Superadmin only.',
      },

      promo_status: {
        url: BASE + '/api/promos/:id/status',
        method: 'PATCH',
        request: {
          header: { Authorization: 'Bearer <superadmin token>' },
          body: { status: 'INACTIVE' },
        },
        notes: 'body { status: ACTIVE|INACTIVE }. The only way to retire a promo — old nota keep the discount they were written with, and a promo that is still ACTIVE but outside its days/time/date window simply does not fire. Superadmin only.',
      },

      // ---- shifts ----
      shiftTemplates: {
        ...screen('/api/shift-templates', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, shiftTemplates.json),
        notes: [
          'Branch-scoped list, every row active or not — the sample row here is isActive:false on purpose: `isActive` is returned, never filtered out server-side, so a screen that only wants live windows filters on the client',
          'filters: ?isActive=true|false|1|0 (exact match, coerced to a boolean — any other spelling is ignored, not a 400), ?search= (name, case-insensitive), ?page=&limit= (limit max 100), ?sort=&sortDir=asc|desc (sort fields: id, name, startTime, endTime, isActive, createdAt; default startTime asc)',
          'the query string is NOT a tenant selector: ?branchId= is ignored, the branch comes from the session or X-Branch-Id',
          'A shift window is [startTime, endTime) in Jakarta wall-clock time; two templates of one branch may not overlap, and that guard counts INACTIVE rows too — deactivating a window does not free the hours, so retire it only when the window is gone for good',
          'each row carries `closeGraceMinutes` — the tolerance after endTime before a close counts as `late`. It belongs to the window, so the close hour follows the shift hour instead of a fixed hour shared by every branch',
          'isActive=false is NOT a soft delete of history: orders already stamped with that shiftId keep it, and the reports still resolve the template name',
          'Write surface: POST /api/shift-templates (create), PUT /api/shift-templates/:id (content only), PATCH /api/shift-templates/:id/status (the ONLY way to flip isActive). There is no DELETE route in this family',
        ].join('; '),
      },

      shiftTemplate_create: {
        ...screen('/api/shift-templates', 'POST', {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { name: 'Shift Fixture', startTime: '03:00', endTime: '03:30', closeGraceMinutes: 90 },
        }, shiftCreate.json),
        notes: [
          'branchId comes from the session (X-Branch-Id); sending it in the body is a 400 — a shift belongs to exactly one branch and is never created cross-branch',
          'startTime/endTime are "HH:MM" strings, stored as minutes-of-day — NOT instants, so a client must never send a full ISO timestamp',
          'closeGraceMinutes is OPTIONAL: how many minutes after endTime still count as an ON-TIME close. Omitted = 60 (the column default). 0 is legal and means punctual only. Range 0..720. It is a property of the WINDOW, not a global setting, because branch windows are uneven — one hour is half of a two-hour shift and nothing on a twelve-hour one',
          'a new template is born isActive:true — there is no isActive field on create',
          '409 when the name is taken in the branch, and 409 when the window overlaps any other template of the branch (message names the colliding shift)',
          'startTime == endTime is a 409: a window must cover at least one minute',
        ].join('; '),
      },

      shiftTemplate_update: {
        ...screen('/api/shift-templates/:id', 'PUT', {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { endTime: '03:45', closeGraceMinutes: 45 },
        }, shiftUpdate.json),
        notes: [
          'CONTENT ONLY: name, startTime, endTime, closeGraceMinutes — at least one is required, and an empty body is a 400',
          'changing closeGraceMinutes only moves the `late` boundary: a closure already SETTLED keeps the `late` it was written with, while an auto-closed row still waiting for its drawer count is judged against the template as it stands when the cashier finally counts',
          'isActive is NOT accepted here. The schema is strict, so sending it is a 400 "Unrecognized key" — see shiftTemplate_update_rejects_status',
          'the overlap guard excludes the row being edited and re-checks the new window against the branch',
          'a template of another branch is a 404, never a 403',
        ].join('; '),
      },

      shiftTemplate_update_rejects_status: {
        ...screen('/api/shift-templates/:id', 'PUT', {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { name: 'Shift Fixture', isActive: false },
        }, shiftPutRejectsStatus.json),
        notes: 'This is the trap: isActive looks like an updateable field and is refused with 400 VALIDATION_ERROR ("field: Unrecognized key: \\"isActive\\""). Toggling a shift is PATCH /api/shift-templates/:id/status, not this route.',
      },

      shiftTemplate_status: {
        ...screen('/api/shift-templates/:id/status', 'PATCH', {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { isActive: false },
        }, shiftStatus.json),
        notes: [
          'body { isActive: boolean } — the ONLY activation path for a shift template',
          'isActive=false stops the template from being resolved for NEW work: order create and payment stamping both look up the ACTIVE template whose [startTime, endTime) contains the current Jakarta time, so a branch whose every window is retired answers 409 "No shift covers the current time" on POST /api/orders and on POST /api/orders/:id/payments',
          'deactivating does NOT free the hours: the overlap guard still counts the retired window, so a replacement with the same hours is a 409 until the retired one is edited away',
          'it is not a delete: orders already stamped with this shiftId keep it, GET /api/shift-templates still returns the row with isActive:false, the auto-close route still resolves it (its lookup is by branch, not by status), and the shift recap/dashboard keep naming it',
          'reactivating restores resolution immediately — no re-creation, no new id',
        ].join('; '),
      },

      // ---- orders (nota) ----
      // The cart screen comes BEFORE the create on purpose: a till calls it on
      // every keystroke and only then posts the nota.
      notaPreview:
        previewExampleBody && previewExample?.status === 200
          ? {
              // Built by hand instead of screen() so the REQUEST keeps as many
              // lines as the RESPONSE: screen() trims the request at the default
              // listLimit of 1, which would show a one-line cart answered by a
              // two-line one.
              url: BASE + '/api/orders/preview',
              method: 'POST',
              request: {
                header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id },
                body: trim(previewExampleBody, 0, 3, 5),
              },
              // maxDepth 5 so items[] survives the cut: at the default depth the
              // lines collapse to ["..."] and the per-line discount — the whole
              // reason this endpoint exists — would not be documented at all.
              response: trim(previewExample.json, 0, 3, 5),
              notes: [
                'READ-ONLY: this route prices a cart and writes NOTHING — no order, no daily_seq consumption (calling it on every keystroke does not punch holes in the nota numbering), no customer row for becomeMember, no payment. POST /api/orders remains the only route that creates a nota',
                'the body is the SAME payload POST /api/orders accepts: same validation, same service and price rules, same error codes. Send what you would send to create, minus the parts the cashier has not typed yet',
                'the response is a CART, not a nota: there is no id, no code and no dailySeq, because none exists until the create. Never print this object as a receipt',
                'the totals come from the SAME code path as the create, so preview.total is the figure the create will write for that same body. If the two ever disagree, trust the create',
                'NOT A RESERVATION: between preview and create another till can spend the member last LOAD reward, or a catalogue promo window can close. When the create answers 400 (overpay, reward already gone), preview again and re-render — never retry the same body blindly',
                'money guards fire only when money is sent: with payments present an overpay is refused HERE with exactly the message the create gives; with payments omitted the cart still prices a settle:true line that has no money behind it yet, while the create keeps refusing that',
                'customer.becomesMember is the EFFECTIVE state: with becomeMember:true on a non-member row the cart already prices the LOAD reward, while customers.is_member stays 0 until the create commits. Quote from this response, never from an is_member you read earlier',
                'loadPromo is null when the policy is inactive, or the customer is neither a member nor becoming one. When present it is { isActive, paidLoadsBefore, rewardAmount, totalLoads, rewardsUsed, rewardsAvailable, applied, discountLabel, loadsInCart } — applied is the rupiah already taken off THIS cart and discountLabel is the exact string the printed nota must show (POTONGAN LOAD KE-<n>)',
                'items[] mirrors the create response line for line: subtotal, unitType, qty, unitPrice, grossAmount, discountAmount, discountLabel, netAmount, sortOrder, settle. subtotal and grossAmount are the line price BEFORE the discount (same meaning as the nota-level subtotal); netAmount is what the customer pays for the line (subtotal - discountAmount). NEVER subtract discountAmount from netAmount, and never subtract the nota-level discount from a line that is already net — that counts the same promo twice. Render the cut from discountLabel and discountAmount — the reward is derived from the member ledger and cannot be predicted on the device',
                'warnings[] is advisory text for the cashier (the cart spends the member last available reward; the member has a reward but no LOAD line in the cart). It is not an error: show it, do not block the sale on it',
              ].join('; '),
            }
          : undefined,

      createNota: {
        url: BASE + '/api/orders',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: {
            items: [
              { serviceId: 1, qty: '2.5', notes: 'cabutan' },
              // settle: this line is paid IN FULL by the payments of this same
              // request, so it is born settled and the rest of the nota stays open.
              { serviceId: 7, qty: '1', settle: true },
            ],
            payments: [{ method: 'CASH', amount: '15000' }],
            customerId: null,
            customerName: 'Bu Siti',
            customerPhone: '0812-3456-7890',
            customerAddress: 'Jl. Melati 12, Paiton',
            garmentCount: 12,
            pickupDate: '2026-12-14',
            pickupSlot: 'SORE',
            pickupTime: '15:30',
            useFree: false,
            becomeMember: false,
            code: null,
          },
        },
        // POST /api/orders answers with the SAME OrderView that notaDetail and
        // notaReceipt return, so the example is a real nota read back rather
        // than a hand-written stub. The generator never POSTs here on purpose:
        // a contract run must not write a nota into the database.
        response: order.json?.data
          ? trim({ success: true, data: order.json.data }, 0, 3, 5)
          : undefined,
        notes: [
          'totals (subtotal/total/paidAmount/bbAmount) are NEVER sent — server computes them',
          'unitPrice is validated against the effective price (override+promo); stale device price = 400',
          'no shift id is sent — the server resolves the covering shift template from the Jakarta clock (409 when none covers now)',
          'the nota businessDate is server-derived too, and it is the date the COVERING SHIFT OPENED, not the calendar date on the wall: a 22:00-08:00 shift rung up at 02:00 still files under the previous date, so one night of takings stays in one shift recap instead of splitting at midnight; read businessDate off the response rather than assuming today',
          'customerPhone (optional) is the WhatsApp number, snapshotted on the nota: send it for a walk-in (customerId null) — the only place it can live; with a customerId the server copies customers.phone when omitted and an explicit value overrides it',
          'customerPhone accepts 08xx / 628xx / +628xx and is normalised to one 08xx form (0812-3456-7890 -> 08123456789); implausible = 400 VALIDATION_ERROR; absent/unknown = null',
          'customerAddress (optional) is the delivery/pickup address, a header SNAPSHOT on the same rule as customerPhone: send it for a walk-in (customerId null) — the only place it can live; with a customerId the server copies customers.address when omitted and an explicit value overrides it. Trimmed, max 500 characters (the customer form cap) — longer = 400 VALIDATION_ERROR; empty/whitespace = null, never an empty string. Returned as customerAddress on create/detail/list and as customer.address on the receipt and preview payloads. The response example below is a READ-BACK of a nota that predates this feature, so its customerAddress: null is expected, not a sign the field was dropped',
          'garmentCount (optional) is jumlah potong pakaian yang dicuci, a RECEIPT-TIME snapshot: whole number 0-999, absent = 0 (kasir tidak menghitung), decimal/negative/over 999 = 400. It is NOT derived from items — a line is a SERVICE unit (kg/saset/load), this is the garment count typed at the counter. It prints on the nota and the reports sum it (shift recap rows + Rekap sheet POTONG column, voided notas count 0 in the total)',
          'pickupDate (optional, YYYY-MM-DD) + pickupSlot (optional, PAGI | SORE | MALAM) + pickupTime (optional, HH:MM) are the PICKUP PROMISE the kasir makes at the counter, printed on the nota so a reprint still shows it. They are a header SNAPSHOT like garmentCount — never derived from the items. The pair is ALL-OR-NOTHING: a date without a slot, or a slot without a date, is a 400 VALIDATION_ERROR, because half a promise is not a schedule; omit BOTH when no pickup is promised and the nota carries null/null, which is what every nota written before this feature has. pickupDate must be a real calendar day in YYYY-MM-DD form (no timestamp, no slashes; 2027-02-30 is a 400) and it must not be EARLIER than the nota businessDate — the laundry cannot be collected before it was dropped off; the businessDate itself is allowed, so a same-day express nota is legal. pickupSlot is a named window, not a clock time: the shop promises morning/afternoon/evening, not an hour it cannot keep; an unknown value (SIANG, sore, SORE ) is a 400. pickupTime is the SEPARATE exact hour, printed after the slot: 24-hour HH:MM with a leading zero ("15:30"), so 9:30, 15:30:00, 24:00 and a bare 15 are all 400. It is OPTIONAL even when the date and slot are present — promising "sore" without pinning an hour is normal — but it is never legal on its own: pickupTime without pickupDate + pickupSlot is a 400 VALIDATION_ERROR, because an hour with no day is not a schedule the nota can print. Omit the key entirely when no hour was promised; null is not accepted. The response carries pickupTime as "HH:MM" or null. The response ALSO carries pickupLabel (string | null): the promise already formatted as the print text the nota shows, e.g. "14 Des, Sore" or "14 Des, Sore 15:30" when an hour was agreed — Indonesian month abbreviation, slot title-cased, and the exact hour appended only when pickupTime is set. Print `Diambil : ` + pickupLabel and do NOT re-format pickupDate/pickupSlot on the device, for the same reason settlementLabel exists: a phone whose timezone or locale is wrong would otherwise print a different document than the one the server filed. pickupLabel is null exactly when pickupDate is null, so a nota with no promise prints no line at all. The response echoes the triple back unchanged on the nota that was just created — the response example below is a READ-BACK of a nota that predates this feature, so its null/null/null is expected, not a sign the triple was dropped',
          'useFree=true (admin only): full-free nota, requires customerId, payments must be empty, consumes a loyalty slot',
          'becomeMember=true (kasir checkbox "mau jadi member"): walk-in auto-creates a member customer row (CUST-<NNN>, is_member=1) linked to the nota in the same transaction; an existing customerId is flipped to member. The code is minted by the SAME allocator POST /api/customers uses — one sequence per branch, read as MAX(numeric suffix), so an operator-typed code like CUST-B19B92D1 already in the branch is skipped instead of parsed and the new code is not necessarily 001',
          'code is accepted on this payload as null (or omitted) and nothing else — the Android app builds the customer form and the nota form from one object, so it sends code:null on both routes; here it means "no code from me" and is ignored, while a REAL code is a 400 because the member row is minted inside the nota transaction',
          'instant-DONE: a nota whose lines have no FULL_SERVICE and no EXPRESS service is born status DONE with finishedAt (self-service wash — skips the production queue); mixed nota follows RECEIVED->PROCESSING->DONE->PICKED_UP as usual',
          'statusBayar: LUNAS | BAYAR_BELAKANG; statusProduksi chain: RECEIVED->PROCESSING->DONE->PICKED_UP',
          'each returned item carries subtotal (line price BEFORE the discount, identical to grossAmount and to the nota-level meaning), discountAmount (catalogue promo + LOAD reward on that line), discountLabel (POTONGAN LOAD KE-<n>, null unless a member LOAD reward landed on it), netAmount (what the customer pays for that line: subtotal - discountAmount, the settlement basis), settled/settledAt (false/null until the line is paid in full) and settlementLabel (the same fact as PRINT TEXT: \"LUNAS 08/12 22:46\" once the line is paid, null while it is open; the stamp is already Asia/Jakarta, so print the string instead of formatting settledAt on the device)',
          'THE RESPONSE IS THE PRINTABLE NOTA: it carries everything the paper needs in one payload — branch {code,name,address,phone} for the header, shiftName, customerCode, items[] with unitType and sortOrder, payments[], and the CASH tendered/change figures. The till does NOT need a follow-up GET /:id/receipt to print; that route returns the same OrderView wrapped with a balance block and printedAt, for reprints from history',
          'items[].unitType is the catalogue unit (KG / LOAD / COIN / JERIGEN / PIECE) joined from the service row, because qty alone cannot tell "2.5 kg" from "2.5 loads"; it is null when the service row is gone, so print the bare number instead of failing',
          'items[] are returned in sortOrder, which is the position of the line in the items array you sent — a reprint lists the lines the way the cashier entered them, not in id order',
          'item.subtotal is the line price BEFORE the discount — the same meaning as orders.subtotal — so sum(items.subtotal) = orders.subtotal, and sum(items.netAmount) = orders.total whenever no manual nota-level discount was sent. NEVER subtract discountAmount (or orders.discount) from netAmount: that counts the same promo twice, which is exactly how a 30.000 line with a 10.000 LOAD reward got printed as 10.000 while the server charged 20.000',
          'settle:true on an item means "this line is paid in full by the payments of THIS request" — the sum of the flagged lines netAmount must equal the sum of payments EXACTLY (one rupiah off = 400 naming both figures, no nota created); a flagged line is stamped settled at creation and one payment_allocations row per settled line records which payment bought it',
          'settlement (nota level) splits the lines by money: settledAmount and openAmount (sums of netAmount), settledLines and openLines (counts), and openItemIds — the ids of the lines still to collect, in printed order. A nota paid in two visits (soap at drop-off, wash at pickup) is collected with ONE call: POST /api/orders/:id/payments { amount: settlement.openAmount, itemIds: settlement.openItemIds }, and since both figures come from the server the exact-sum guard cannot be tripped by a client that re-added the lines itself. openAmount equals bbAmount on every nota except one carrying a MANUAL nota-level discount, which no line holds',
          'a line whose netAmount is 0.00 (fully discounted, e.g. a LOAD reward that covers the whole line) is settled with NO allocation row — the table only accepts a positive amount, so there is no money to attribute',
          'settle:true is refused on a useFree nota (400 — a free nota is settled by construction) and on a nota with no payments (400 — nothing pays for the line)',
          'the member LOAD reward is applied server-side at create time and the device MUST NOT predict it: at most ONE line per nota, chosen by the SERVER as the LOAD line with the highest grossAmount (qty x unit price, before any discount), tie-broken by the higher unitPrice and then by the earliest line in the request array; the cut is capped at that line remaining balance with the residue forfeited. It only fires when the settings policy is active, the customer is a member and a reward is available. Read the outcome back from items[].discountLabel / items[].discountAmount / orders.discount — a device that ranks lines its own way (by unit price, or by qty) can pick a DIFFERENT line than the server and then disagree with the receipt',
        ].join('; '),
      },

      notaList: {
        ...screen('/api/orders?page=1&limit=20', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } }, orders.json),
        notes: [
          'query: page, limit, search (matches code OR customerName), status, payment, customerId, from, to (YYYY-MM-DD, inclusive of BOTH ends)',
          'status is where the WASH is (RECEIVED, PROCESSING, DONE, PICKED_UP, CANCELLED) and payment is whether the MONEY is in (all, pending, paid) — two independent axes, so a nota can be PICKED_UP and still owed. Combine them freely; see notaListPending for the piutang tab',
          'payment=pending is bbAmount > 0 and payment=paid is bbAmount <= 0, read from orders.bb_amount — the same column the dashboard sums as `receivable` and /api/receivables lists. A CANCELLED nota is in NEITHER bucket (the wash was voided: nothing to collect, nothing paid); it is only reachable with ?status=CANCELLED, and that explicit status keeps the payment filter from hiding it',
          'an unknown ?payment= value is a 400, not a silent no-op: a typo must not look like a working tab that never narrows anything',
        ].join('; '),
      },

      // The "Pending" tab, sampled from a branch that actually has a piutang so
      // the body is non-empty and bbAmount shows a real remainder.
      notaListPending: pendingNotas
        ? {
            ...screen('/api/orders?payment=pending&page=1&limit=20', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } }, pendingNotas.json),
            notes: [
              'every row here has bbAmount > 0 — the money still owed on that nota; the total is the count of pending notas, NOT a sum of money (the dashboard owns the rupiah total, see transaksi_dashboard)',
              'order.settlement.openAmount is NOT the filter basis: a nota written before per-item settlement existed has its lines open while bbAmount is 0, and the older nota keeps bb_amount as the authoritative piutang',
              'collecting one is POST /api/orders/:id/payments { amount: settlement.openAmount, itemIds: settlement.openItemIds } — both figures come from the server',
            ].join('; '),
          }
        : undefined,

      // listLimit 3 so a two-visit nota shows BOTH lines — the settled one that
      // prints "LUNAS ..." and the open one the pickup visit collects. At the
      // default limit of 1 the example kept only the first line, so the
      // settlementLabel field documented itself as always null.
      notaDetail: screen('/api/orders/:id', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } }, order.json, { maxDepth: 5, listLimit: 3 }),

      notaReceipt: receipt
        ? {
            // maxDepth 5 so the LINES actually appear: at the default depth the
            // receipt's items array sat at the cut-off and documented itself as
            // ["..."], hiding every field a printer reads.
            ...screen('/api/orders/:id/receipt', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } }, receipt.json, { maxDepth: 5, listLimit: 3 }),
            notes: [
              'customer is null for a walk-in (no customer row) — order.customerPhone still carries the number snapshotted on the nota, so the WhatsApp button works either way',
              'order is the SAME object POST /api/orders and GET /api/orders/:id return: printing needs no extra fields from this route, only the balance block and printedAt added here for a reprint from history',
              'balance.remaining is total - paid and fullyPaid is remaining === "0.00"; both are server-computed so a reprint never re-derives money on the device',
              'order.items[].settlementLabel prints the paid lines (\"LUNAS 08/12 22:46\", null while open) and order.settlement names the open ids + openAmount, so the reprint of a two-visit nota shows the cashier which lines the earlier visit already paid for and exactly what is left to collect',
            ].join('; '),
          }
        : undefined,

      notaPayment: {
        url: BASE + '/api/orders/:id/payments',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          // itemIds: settle THESE lines and nothing else. The amount must equal
          // the named lines netAmount exactly; omit itemIds to pay the balance.
          // Taken from the sampled nota's own `settlement` block so the example
          // is the pickup call of a real two-visit nota (settle.openAmount +
          // settle.openItemIds) instead of a hand-written id that may not exist.
          body: paymentExample,
        },
        notes: [
          'amount = money APPLIED; tenderedAmount = cash handed over (change computed). QRIS sends no tenderedAmount',
          'itemIds (optional, 1..50 ids, no repeats): settle exactly these lines of THIS nota — per-item partial settlement, the rest of the nota stays open with bbAmount untouched by them',
          'the named lines must add up to `amount` EXACTLY (their netAmount sum); one rupiah off = 400 naming both figures, and nothing is stamped, allocated or paid',
          'a line is settled ONCE: naming an already settled line = 400; an id that belongs to another nota = 400 (it does not belong to this nota); the same id twice = 400 (it would be counted twice). The already-settled refusal ends with "Still open: <ids>" (or "Nothing is open on this nota any more"), so a till that printed the nota BEFORE the first payment can recover by sending those ids instead of retrying blind',
          'each settled line gets one payment_allocations row pointing at this payment, so the ledger says which money bought which line; a line whose netAmount is 0.00 gets no row (the table only accepts a positive amount)',
          'omit itemIds to apply money to the balance: when that closes the nota (bbAmount 0.00) every open line is stamped settled, and allocations are written only if the open lines netAmount sum equals `amount` exactly — on a nota with a manual nota-level discount they never are, so no allocation is invented',
          'per-line settlement is refused (400) on a nota that carries a manual nota-level discount: that discount is not attached to any line, so no line-level split can be exact — settle the nota balance instead',
        ].join('; '),
      },

      notaStatus: {
        url: BASE + '/api/orders/:id/status',
        method: 'PATCH',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id }, body: { status: 'DONE' } },
        notes: 'Lifecycle enforced; skipping steps = 409. PICKED_UP and CANCELLED are terminal (CANCELLED only via void approval).',
      },

      piutang: screen('/api/receivables', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, receivables.json),

      // ---- void (pengajuan batal) ----
      pengajuanBatal_create: {
        url: BASE + '/api/orders/:id/void-requests',
        method: 'POST',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id }, body: { reason: 'salah input' } },
        notes: 'Kasir asks; only RECEIVED/PROCESSING orders; one PENDING per order (409).',
      },

      pengajuanBatal_list: screen('/api/void-requests?status=PENDING', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, voidReqs.json),

      pengajuanBatal_decide: {
        url: BASE + '/api/void-requests/:id/decide',
        method: 'POST',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id }, body: { decision: 'APPROVED' } },
        notes: 'Owner decides. APPROVED -> order CANCELLED + stock/coins restored + loyalty slot returned. Requester cannot decide their own (403).',
      },

      // ---- expenses ----
      // `kind` is the mode: OPERATIONAL moves money only, RESTOCK moves money AND
      // raises the branch's shelf counter. `items` is `[]` for every operational
      // row, never null.
      pengeluaran: {
        ...screen(
          '/api/expenses?from=2026-12-01&to=2026-12-31',
          'GET',
          { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': expenseBranch.id } },
          expenses.json
        ),
        notes:
          'Every row carries `kind`: OPERATIONAL moves money only and always ships `items: []` (never null); ' +
          'RESTOCK moves money AND raised the branch shelf, and ships one populated item per purchased service — ' +
          'the exact item shape is in pengeluaran_restock_create.response.data.items. `?kind=RESTOCK` filters to ' +
          'purchases only, an unknown value is ignored rather than a 400. A voided row (status INACTIVE) stays on ' +
          'the list, which is why money-out reports must filter on status.',
      },

      pengeluaran_create: {
        url: BASE + '/api/expenses',
        method: 'POST',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': expenseBranch.id }, body: { category: 'LISTRIK', amount: '50000', note: 'token listrik' } },
        notes: 'OPERATIONAL (kind defaults to OPERATIONAL, so this body is the whole contract). Free-text category (LISTRIK/AIR/GAS/GAJI/LAINNYA). Soft-delete = PATCH /api/expenses/:id/status {status:"INACTIVE"}. To buy stock, use pengeluaran_restock_create instead — that is the only body that touches the shelf.',
      },

      pengeluaran_restock_create: {
        url: BASE + '/api/expenses',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': expenseBranch.id },
          body: {
            kind: 'RESTOCK',
            category: 'RESTOCK',
            note: 'Soap and softener from supplier',
            items: [
              { serviceId: 1, quantity: 20, unitCost: '7500' },
              { serviceId: 2, quantity: 10, totalCost: '120000' },
            ],
          },
        },
        response: {
          success: true,
          data: {
            id: 1,
            branchId: 1,
            kind: 'RESTOCK',
            category: 'RESTOCK',
            amount: '270000.00',
            note: 'Soap and softener from supplier',
            recordedBy: 1,
            recordedAt: '2026-01-01T00:00:00.000Z',
            status: 'ACTIVE',
            items: [
              { serviceId: 1, code: 'CK-SABUN', name: 'Sabun Cuci', unitType: 'PCS', quantity: 20, unitCost: '7500.00', subtotal: '150000.00' },
              { serviceId: 2, code: 'CK-SOFT', name: 'Softener', unitType: 'LITER', quantity: 10, unitCost: '12000.00', subtotal: '120000.00' },
            ],
          },
        },
        notes: 'Restocking the branch shelf. TWO PRICE MODES per line, exactly ONE of unitCost (per-unit price) or totalCost (line total off the supplier receipt) — the app renders a dropdown with both options per line and sends whichever the cashier picked; both in one line or neither is a 400 "send either unitCost or totalCost for serviceId <id>" (+"not both" when both were sent); the modes can be mixed freely across lines in one request. `amount` is DERIVED, never sent: the server computes the sum of the line subtotals and a body carrying `amount` is a 400 ("amount is computed from the restock lines and cannot be sent"). A unitCost line subtotal is quantity x unitCost; a totalCost line subtotal is the totalCost value EXACTLY (no per-unit rounding — 15 pcs totalling 10000 costs 10000.00), so the invariant amount = sum(items[].subtotal) always holds. totalCost must be > 0 ("totalCost must be greater than zero"). The stored/returned unitCost of a totalCost line is a ROUNDED ESTIMATE (totalCost / quantity, 2 dp — 10000/15 -> 666.67), kept only because the audit column needs a per-unit figure; on read-back (GET /expenses) a totalCost line subtotal is recomputed from that estimate and may differ by a cent from the receipt — the header amount is the authoritative money. One transaction writes the expense, its expense_items lines and one PURCHASE stock movement per line, so money can never be recorded without the stock it bought. Each line must name an ACTIVE, stock-tracked service that is either global (branch_id NULL) or owned by this branch; a duplicate serviceId is a 400. A delivery fee, a discount or a rounding difference is a SEPARATE operational expense — that is what `category` is for. GUARD: this body needs canCreate on menu "branchExpenses" (ADMIN_CABANG only), so a cashier holding only "expenses" gets 403 here and 201 on pengeluaran_create.',
      },

      pengeluaran_restock_void: {
        url: BASE + '/api/expenses/:id/status',
        method: 'PATCH',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': expenseBranch.id }, body: { status: 'INACTIVE' } },
        notes: 'Voiding a RESTOCK expense reverses the shelf movement in the same transaction (one PURCHASE_VOID row per line, negative quantity). It REFUSES with 409 when a line\'s stock was already sold or counted down — the message names the item and the quantity still on the shelf, and nothing is written; record a manual count (PUT /api/branch-stocks/:serviceId) first, then void. Re-sending the current status writes no movement rows at all (idempotent). Re-activating (ACTIVE) adds the quantity back. Needs canUpdate on menu "branchExpenses" in addition to "expenses".',
      },

      // ---- reports ----
      rekapShift: {
        ...screen(
          `/api/reports/shift-recap${recapQuery}`,
          'GET',
          { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } },
          recap.json,
          // `perCashier` sits at depth 3 and its rows at depth 4; the default
          // walk would collapse the whole array to "..." and hide the one field
          // the client actually needs to join on.
          { listLimit: 5, maxDepth: 4 },
        ),
        notes:
          'Computed LIVE from raw data for exactly one (date, shiftTemplateId) — nothing is stored until POST /api/shift-closures. Both query params are REQUIRED; a bare call is 400. ' +
          '`shift.id` echoes the shiftTemplateId you sent, and `orders.shift_id` IS that template id, so a nota row and this recap join on the same number. ' +
          'perCashier[] is keyed by `userId` (users.id) and sorted ascending by it — JOIN ON userId, never on `name`: `name` is a display string that falls back to `User #<id>` once the user row is gone, and two cashiers may legitimately share a name. ' +
          'A cashier appears here if they RECEIVED a payment OR CREATED a nota in that window, so a row can carry orderCount 0 (took money, wrote no nota) or cash/qris "0.00" (wrote notas, took no money). A cashier with neither is absent, not zero-filled. ' +
          '`cash`/`qris`/`receivable`/`expenses` are 2-decimal money strings summed in integer cents; `receivable` is SUM(orders.bb_amount) and `expenses` is branch-wide for the date (expenses carry no shift link). Voided notas and their payments are EXCLUDED from every number. ' +
          'branchId/branchName are the caller branch here; they are null in the consolidated variant (rekapShift_all).',
      },

      tutupKasir: {
        url: BASE + '/api/shift-closures',
        method: 'POST',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id }, body: { businessDate: '2026-12-02', shiftTemplateId: 1, physicalCash: '150000' } },
        notes:
          'Server RECOMPUTES the recap and freezes it. Closing is a SETTLEMENT, so two timing rules apply. ' +
          '(1) The shift window must have ENDED: a close while the template window still contains the clock is 409 "has not ended", and the message names the earliest close time in Jakarta HH:MM — surface it, do not retry blindly. ' +
          '(2) The grace is the TEMPLATE\'s `closeGraceMinutes` after the window end (default 60, 0 = punctual only). Inside it the close is punctual (`late: false`); at or past it the close still succeeds with 201 but is flagged `late: true`. The grace is per shift on purpose — branch windows are uneven, so one fixed hour would be half of a two-hour shift and nothing on a twelve-hour one. There is NO upper bound — a close three days late is accepted and simply reported as late, so never hide the button. ' +
          '`physicalCash` is REQUIRED here (400 without it) and is the drawer count; `variance` = physicalCash - cash is computed server-side, never sent. ' +
          'The response carries `settledAt` (ISO instant the drawer was counted), `late` (boolean, null only when not settled) and `settled` (derived: settledAt != null). ' +
          'A midnight-crossing window (e.g. 22:00-08:00) ends on the FOLLOWING calendar day, and the grace is measured from that real end, not from the date the shift is filed under. ' +
          '`businessDate` is the date the shift STARTED. Send that one. If the app only knows the calendar date it is standing on, a crossing shift closed after midnight arrives one day too late and its window has not even opened — the server then files the close under the previous date instead of refusing it, and the response carries the date actually used in `businessDate`; trust the response, not the request, when they disagree. A same-day window is never re-dated: an unended one stays the 409 above. ' +
          'One closure per (branch,date,shift) = 409 duplicate. Immutable once settled: the only write-after-create is the settlement of an auto-closed row (tutupKasir_settle) — there is no update or delete route.',
      },

      tutupKasir_list: screen('/api/shift-closures?from=2026-12-01&to=2026-12-31', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, closures.json),

      tutupKasir_auto: {
        url: BASE + '/api/shift-closures/auto',
        method: 'POST',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id }, body: { businessDate: '2026-12-02', shiftTemplateId: 1 } },
        notes: 'Auto-close fired by the app when a staff ends their session. Same close-timing rule as the manual close: 409 "has not ended" while the template window still contains the clock, and the `closeGraceMinutes` of the template only decides `late` — it never refuses. Other guards: 409 when a PENDING void request blocks, 409 "already closed" for a second close (idempotent with manual POST /api/shift-closures via the same unique constraint). An auto close SETTLES NOTHING: `physicalCash`, `variance`, `settledAt`, `late` and `settledBy` all come back NULL and `settled` is false, because the last staff clocking out is not a drawer count. That is the CLOSED_UNSETTLED state, and it is not a dead end: any cashier of the branch (or its admin) counts the drawer later with PATCH /api/shift-closures/:id/settle { physicalCash }, which fills `physicalCash`/`variance`/`settledAt`/`late`/`settledBy` on the SAME row — it never creates a second closure. The count is accepted only ONCE (a second settle is 409), and only after the shift window has ENDED: inside the template grace `late` is false, past it the settle still succeeds with `late: true` and no upper bound. `physicalCash` is NOT accepted here. closedBy = the calling staff. `businessDate` is the date the shift STARTED, and for a crossing shift closed after midnight the server files the row under the previous date when the app sends the calendar date — the `businessDate` in the response is the one that counts, and it is the date the drawer count has to be looked up under.',
      },

      tutupKasir_settle: {
        ...screen('/api/shift-closures/:id/settle', 'PATCH', {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: { physicalCash: '150000' },
        }, settleCaptured.json),
        notes: [
          'the drawer count for a shift that was AUTO-closed at logout (see tutupKasir_auto) — this is the only write-after-create the module has',
          '`physicalCash` is the ONLY accepted field: the row identity is the URL id, and the date/shift/recap are already frozen on the row. Any other key (including `branchId`) is a 400 VALIDATION_ERROR',
          'it UPDATEs the existing row: `physicalCash`, `variance` (= physicalCash - cash, server-computed), `settledAt`, `late` and `settledBy`/`settledByName` are filled in; the row count never grows, so the one-closure-per-(branch,date,shift) rule survives',
          'the count is written ONCE: a second settle of the same row is 409 "already settled", and a row a MANUAL close already settled is 409 too — a settled closure is immutable history',
          'the snapshot is NOT recomputed — it was frozen at close time and settling must not rewrite it',
          'same timing rule as the close: the shift window must have ENDED (409 "has not ended" otherwise, which in practice never happens for an auto-closed row), inside the template\'s `closeGraceMinutes` `late: false`, past it the settle still succeeds with `late: true` and no upper bound. The sample above is past the grace, hence `late: true`',
          '200, not 201: nothing is created. 404 for an unknown id and for another branch\'s row (a foreign closure does not exist for this caller — never 403)',
          'GUARD: canUpdate on menu "shiftClosures" — KASIR and ADMIN_CABANG both hold it, because the drawer is counted by the cashier who worked the shift, not only by the owner',
        ].join('; '),
      },

      laporanStokItem: screen('/api/reports/stock-items?from=2026-12-01&to=2026-12-31', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, stockItems.json),

      // The whole "Data Transaksi" screen in ONE call: summary card, shift legend,
      // 7-day stacked chart series and the nota list. `listLimit: 3` / `maxDepth: 6`
      // are required — the default walk would collapse `buckets` to ['...'] and the
      // client would never see that `segments` repeats every shift, zeros included.
      transaksi_dashboard: {
        ...screen(
          `/api/reports/transaction-dashboard?from=${dashboardRange.from}&to=${dashboardRange.to}`,
          'GET',
          { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } },
          dashboard.json,
          { listLimit: 3, maxDepth: 6 },
        ),
        notes:
          'Everything the "Data Transaksi" screen draws, in one call: summary card, shift legend, ' +
          'bucketed chart series and the nota list. Every id in this document is a placeholder ' +
          '(all 1) — at runtime `segments[].shiftId` is distinct per shift template, but key the ' +
          'chart series on `segments[].name`, because `segments` must stay in the same order as ' +
          '`shifts[]` and always carries EVERY shift including the zero rows. `bucket.total` equals ' +
          'the sum of its segments. Buckets are chunked from `period.from` in `bucketDays` slices, ' +
          'so the last one can be shorter; `label` is display text ("2-8 Des", "29 Nov-5 Des"). ' +
          '`orders.returned` can be smaller than `orders.total` when `limit` truncates the list — ' +
          '`total` is the real nota count for the period. `includeVoided=true` lists voided ' +
          '(cancelled) notas too — they are always excluded from cash/qris/billed/chart/shift ' +
          'totals, `orders.voided` counts them for the whole period, and each nota carries `voided`.',
      },

      transaksi_dashboard_preset: {
        url: BASE + '/api/reports/transaction-dashboard?preset=month',
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } },
        notes: 'Period presets instead of from/to (mutually exclusive with them): today | 7d | 30d | month, all resolved in Asia/Jakarta so a 00:30 Jakarta transaction is never filed under the previous day. Omit both and the server defaults to preset=month. bucketDays (1..31, default 7) and limit (1..500, default 50, caps orders.items only) are optional.',
      },

      transaksi_dashboard_all: {
        url: BASE + `/api/reports/transaction-dashboard?from=${dashboardRange.from}&to=${dashboardRange.to}`,
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>' } },
        notes: 'CONSOLIDATED (owner only, ALL scope): omit X-Branch-Id and branch comes back null while every number spans all branches. Money is always a STRING of 2 decimals, never a number. Voided notas (voided_at set) are excluded from every figure and from the list. Invariant the client can assert: billed == cash + qris + receivable.amount. netProfit = cash + qris - expenses. In this mode `shifts[]` carries only the templates that actually earned money in the range (the union of every branch shift plan would be a dozen series, mostly zero, several sharing a name), whereas a single-branch request lists the branch shift plan with its zero rows.',
      },

      laporanTransaksi: screen(`/api/reports/shift-recap-rows?from=${txRange.from}&to=${txRange.to}`, 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } }, shiftRecapRowsDoc, { listLimit: 2, maxDepth: 5 }),

      laporanTransaksi_all: {
        url: BASE + `/api/reports/shift-recap-rows?from=${txRange.from}&to=${txRange.to}`,
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>' } },
        notes: 'CONSOLIDATED (owner only, ALL scope): omit X-Branch-Id -> every branch in one payload, rows and transactions carry branchId/branchName. Branch-scoped callers are always pinned to their own branch. The `transactions` array is the per-NOTA twin of the Excel `Rekap` sheet, so its length equals that sheet\'s data-row count.',
      },

      laporanTransaksi_excel: {
        url: BASE + `/api/reports/shift-recap/export?from=${txRange.from}&to=${txRange.to}`,
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': orderBranch.id } },
        notes: 'Streams an .xlsx (Content-Disposition attachment) with TWO sheets. Sheet 1 "Rekap" is ONE ROW PER NOTA: No. | TANGGAL | SHIFT | STAFF | CUSTOMER, then one column per service SOLD in the range named "<Service Name> (<unit>)" (unit from services.unit_type: KG->kg, LOAD->load, SASET->saset, ITEM->pcs, COIN->koin, JERIGEN->jerigen), then QRIS | CASH | BB. A CANCELLED nota is still listed but its row is struck through and contributes 0 money. Tambah Koin is fed by the coin ledger (coin_movements type JUAL), NOT by an order_item. Sheet 2 "Shift Recap" is the per-shift aggregate (same service-column rule). A service with no sales in the range gets NO column. JUMLAH row sums only the money columns.',
      },

      laporanStokItem_all: {
        url: BASE + '/api/reports/stock-items?from=2026-12-01&to=2026-12-31',
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>' } },
        notes: 'CONSOLIDATED (owner only, ALL scope): omit X-Branch-Id -> report across EVERY branch. data.branchId null + branchName "ALL BRANCHES"; each row carries branchId/branchName (row identity: date+shift+branch); Excel twin adds a Branch column and the title "STOCK ITEM REPORT - ALL BRANCHES ...". Branch-scoped callers are always pinned to their own branch.',
      },

      rekapShift_all: {
        url: BASE + `/api/reports/shift-recap${recapQuery}`,
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>' } },
        response: trim(recapAll.json, 0, 5, 4),
        notes:
          'CONSOLIDATED (owner only, ALL scope): omit X-Branch-Id -> summary.branchId null and branchName null (null MEANS consolidated — it is not a missing branch), while every per-cashier row keeps branchId/branchName of the template\'s own branch. ' +
          'shiftTemplateId still identifies exactly ONE template, so the per-cashier rows cannot span branches here; only `expenses` is genuinely cross-branch, because expenses carry no shift link and are summed across every active branch on that date. ' +
          'Join per-cashier rows on userId exactly as in the branch-scoped variant. Same money rules: 2-decimal strings, voided notas excluded.',
      },

      laporanStokItem_excel: {
        url: BASE + '/api/reports/stock-items/excel?from=2026-12-01&to=2026-12-31',
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } },
        notes: 'Same computation as laporanStokItem but streams an .xlsx (Content-Disposition attachment). Paper-ledger layout: per (date, shift, staff) row each stock item (Sabun/Downy/Kresek, tracksStock services) gets Stok/Jual/Sisa/BB/Qris/Cash/Jumlah columns, TOTAL per shift row, grand JUMLAH row. Money columns formatted #,##0.',
      },

      // ---- stock history (kartu stok) ----
      // One row per (branch, service) for the requested window. `opening` comes
      // from the ledger, not from the shelf counter, so the four numbers always
      // reconcile: closing === opening + in - out.
      laporanStok: {
        ...screen(
          `/api/reports/stock-movements?from=${movementRange.from}&to=${movementRange.to}`,
          'GET',
          { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': movementBranch.id } },
          stockMovementReport.json,
          // `byType` sits at depth 4, its `{in,out,count}` at depth 5. A shallower
          // walk would collapse the breakdown to "..." and hide it from the client.
          { listLimit: 2, maxDepth: 5 },
        ),
        notes:
          'Kartu stok: ONE row per stock-tracked service for the window, quantities are PIECES (integers), ' +
          'never money strings. `opening` is the sum of every ledger delta strictly BEFORE `from` (Asia/Jakarta ' +
          'midnight), `in` is the positive sum inside the window, `out` the absolute value of the negative sum, ' +
          'and `closing = opening + in - out` — the client can assert that identity on every row. `byType` splits ' +
          '`in`/`out`/`count` per movement reason (SALE, PURCHASE, PURCHASE_VOID, ADJUSTMENT, ...); one reason can ' +
          'appear on BOTH sides because ADJUSTMENT is used for a correction up and a correction down. ' +
          '`counterQuantity` is the live shelf number and is a SEPARATE fact from `closing`; `counterMismatch` is ' +
          'only computed when `to` reaches today (a past window has no live counter to compare against) and is the ' +
          'audit signal when the two disagree. A service that was deactivated but still moved inside the window ' +
          'stays on the report with `isActive: false` — a history report must not hide a discontinued item. ' +
          'Rows are ordered by service code.',
      },

      laporanStok_all: {
        ...screen(
          `/api/reports/stock-movements?from=${movementRange.from}&to=${movementRange.to}`,
          'GET',
          { header: { Authorization: 'Bearer <token>' } },
          stockMovementReportAll.json,
          { listLimit: 2, maxDepth: 5 },
        ),
        notes:
          'CONSOLIDATED (owner only, ALL scope): omit X-Branch-Id -> one row per (branch, service) and every row ' +
          'carries branchId/branchName. Quantities are NEVER summed across branches: two shelves holding 10 each ' +
          'are two rows, not one row of 20, because a summed number exists on no shelf. `data.totals` IS a grand ' +
          'total across the rows shown — a cross-branch piece count for the header line, NOT the contents of any ' +
          'single shelf; label it as such and never use it to reconcile one branch. `data.branchId` is null ' +
          'and `data.branchName` reads "ALL BRANCHES". Branch-scoped callers are always pinned to their own ' +
          'branch. Range guards: both dates are required (YYYY-MM-DD), `from` may not be after `to`, and the ' +
          'window may not exceed 366 days — all three are 400.',
      },

      laporanStok_excel: {
        url: BASE + `/api/reports/stock-movements/excel?from=${movementRange.from}&to=${movementRange.to}`,
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': movementBranch.id } },
        notes:
          'Same computation as laporanStok but streams an .xlsx (Content-Disposition attachment, filename ' +
          'stock-movements-<branch>-<from>_<to>.xlsx). Columns: Kode | Nama | Satuan | Awal | Masuk | Keluar | ' +
          'Akhir | Counter | Selisih | Gerakan, plus a JUMLAH row. In consolidated mode a Branch column is added.',
      },

      riwayatStok: {
        ...screen(
          `/api/branch-stocks/movements?from=${movementRange.from}&to=${movementRange.to}`,
          'GET',
          { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': movementBranch.id } },
          movementDrilldown.json,
          { listLimit: 3, maxDepth: 4 },
        ),
        notes:
          'The drill-down behind ONE row of laporanStok: the raw ledger lines, newest first. `quantity` is a ' +
          'SIGNED delta — positive raised the shelf, negative lowered it — so the client shows it with an explicit ' +
          'sign instead of an absolute number. Filters: `from`/`to` (Asia/Jakarta day boundaries, both optional), ' +
          '`type` (a StockMovementType; an unknown value is a 400 naming the allowed ones), `serviceId`, plus the ' +
          'usual `page`/`limit`. `createdByName` is null when the movement has no user behind it (a system ' +
          'adjustment), so render it as "-" rather than an empty cell.',
      },

      // ---- stock & coins ----
      stok: screen('/api/branch-stocks', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, stocks.json),

      stok_all: {
        url: BASE + '/api/branch-stocks',
        method: 'GET',
        request: { header: { Authorization: 'Bearer <token>' } },
        notes: 'CONSOLIDATED (owner only, ALL scope): omit X-Branch-Id -> matrix across every branch; rows gain branchId + branchName. Same for /movements and /coin-movements (+/balance aggregated). PUT opname (write) still 400 without an explicit branch.',
      },

      mutasiStok: screen('/api/branch-stocks/movements', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, stockMovements.json),

      stok_opname: {
        url: BASE + '/api/branch-stocks/:serviceId',
        method: 'PUT',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id }, body: { quantity: 12 } },
        notes: 'Sets the shelf count. Status derived: HABIS/MENIPIS/AMAN. Movements ledger: GET /api/branch-stocks/movements.',
      },

      /**
       * The stock-in path that moves NO money.
       *
       * Kept separate from `stok_opname` because the two mean opposite things:
       * opname says "this is what is on the shelf" (absolute), restock says
       * "this many arrived" (delta). And kept separate from
       * `pengeluaran_restock_create` because that one records a payment; a
       * delivery from the central office is not a branch expense.
       */
      stok_restock: {
        url: BASE + '/api/branch-stocks/restock',
        method: 'POST',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id },
          body: {
            note: 'Central warehouse delivery',
            items: [
              { serviceId: 1008, quantity: 2 },
              { serviceId: 1009, quantity: 12 },
            ],
          },
        },
        response: {
          success: true,
          message: 'Restocked 2 items (+14)',
          data: {
            branchId: 2,
            totalLines: 2,
            totalQuantity: 14,
            items: [
              {
                serviceId: 1008,
                code: 'SABUN',
                name: 'Sabun',
                unitType: 'SASET',
                quantity: 2,
                quantityBefore: 296,
                quantityAfter: 298,
                minStock: 5,
                status: 'AMAN',
                belowMinStock: false,
                movementId: 4088,
                createdAt: '2026-01-01T00:00:00.000Z',
              },
              {
                serviceId: 1009,
                code: 'DOWNY',
                name: 'Downy',
                unitType: 'SASET',
                quantity: 12,
                quantityBefore: 442,
                quantityAfter: 454,
                minStock: 5,
                status: 'AMAN',
                belowMinStock: false,
                movementId: 4089,
                createdAt: '2026-01-01T00:00:00.000Z',
              },
            ],
          },
        },
        notes:
          'Stock ARRIVING at the branch, with NO money attached. `quantity` per line is a POSITIVE DELTA the ' +
          'server ADDS to the counter — never an absolute count. That is the whole difference from PUT ' +
          '/api/branch-stocks/:serviceId (opname), which overwrites: two devices filing a delivery each send a ' +
          'delta, so neither can erase the other, while two opname counts at once silently lose one. A paid ' +
          'delivery must use POST /api/expenses with kind=RESTOCK instead — that is the only path that writes an ' +
          'expense header (this one writes zero expense rows, so do not look for a cost here). Each line appends ' +
          'one stock_movements row of type TRANSFER_IN carrying the signed delta plus quantityBefore/quantityAfter, ' +
          'so the response already has everything needed to render "296 -> 298" without re-fetching the matrix. ' +
          'ALL LINES COMMIT TOGETHER: one bad line rejects the whole receipt with 400 and nothing is applied — a ' +
          'partial delivery note is never returned. 400s: duplicate serviceId, quantity 0/negative/fractional, ' +
          'more than 50 lines, a service that is not stock-tracked, an INACTIVE service, an unknown id, another ' +
          'branch private item, or a body carrying branchId (the branch comes from the session / X-Branch-Id only, ' +
          'and a BRANCH-scoped user cannot be redirected by the header). Permission is branchStock.canUpdate — ' +
          'GUDANG and ADMIN_CABANG; KASIR reads the shelf but is 403 here. 201 on success.',
      },

      mutasiKoin: screen('/api/coin-movements', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, coinMovements.json),

      saldoKoin: screen('/api/coin-movements/balance', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id } }, coinBalance.json),

      mutasiKoin_create: {
        url: BASE + '/api/coin-movements',
        method: 'POST',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': branch.id }, body: { type: 'BELI_SUPPLIER', quantity: 100, note: 'beli koin' } },
        notes: 'type: PANEN_COIN_BOX|KOMPENSASI_MESIN_RUSAK|BELI_SUPPLIER|KOREKSI_AUDIT (manual) — JUAL is system-only (400 on manual POST).',
      },

      /**
       * The decision table an Android screen needs before it can draw a single
       * button: there are now THREE ways stock can move, and picking the wrong
       * one is the bug this block exists to prevent.
       */
      '_stock_rules': [
        'THREE write paths, pick by MEANING not by convenience: (1) stock ARRIVES at the branch and nobody paid -> POST /api/branch-stocks/restock with a POSITIVE DELTA; (2) stock ARRIVES and IS PAID -> POST /api/expenses kind=RESTOCK with items[].unitCost, also a delta, amount computed by the server; (3) RECOUNT the shelf (opname) -> PUT /api/branch-stocks/:serviceId with an ABSOLUTE quantity',
        'restock vs opname is the one that bites: restock quantity is ADDED, opname quantity is WRITTEN OVER. Sending 12 to restock when the shelf holds 296 gives 308; sending 12 to opname gives 12. Two devices filing deliveries both add, so nothing is lost; two devices opname at the same time silently lose one count',
        'never call opname to record a delivery — a delivery that lands while another till is counting gets erased by that count',
        'restock returns quantityBefore/quantityAfter/movementId per line, so the app renders "296 -> 308" straight from the create response and does NOT need to re-fetch GET /api/branch-stocks',
        'restock is ALL-OR-NOTHING: one bad line (unknown service, not stock-tracked, INACTIVE, another branch private item, quantity 0/negative/fractional, duplicate serviceId, more than 50 lines) rejects the whole receipt with 400 and writes nothing. There is no partial delivery note left to clean up',
        'the branch is NEVER in the payload: it comes from the session, or from X-Branch-Id for ALL-scope users. A body carrying branchId is 400, and a BRANCH-scoped user cannot be redirected by the header',
        'permission: restock and opname both need branchStock.canUpdate (GUDANG, ADMIN_CABANG). KASIR can READ the shelf (branchStock.canRead) but gets 403 on both writes — hide the buttons for that role instead of letting the tap fail',
        'restock writes ZERO expense rows. If the operator also paid, that is the expense path, and the two must not be filed for the same delivery or the stock doubles',
        'after any restock/opname, belowMinStock in the response is the authoritative low-stock flag — do not compare quantity against minStock on the client, because minStock is null for a service that never set one',
        'READ side: GET /api/branch-stocks for the matrix, GET /api/branch-stocks/movements for the ledger. Every write above appends one signed row there (TRANSFER_IN for restock, ADJUSTMENT for opname, PURCHASE/PURCHASE_VOID for the expense path), so the ledger is the single audit trail',
        'undo: only the expense path can be voided (POST /api/expenses/:id/void), which writes the compensating PURCHASE_VOID row. A restock and an opname have no undo endpoint — correct them with a new opname, which is exactly why opname is the reconciler',
      ].join('; '),

      // ---- customers + loyalty ----
      pelanggan: screen('/api/customers?search=&page=1&limit=20', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': customerBranch.id } }, custList.json),

      pelanggan_create: {
        url: BASE + '/api/customers',
        method: 'POST',
        request: { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': customerBranch.id }, body: { code: null, name: 'Bu Sari', phone: '<phone>', isMember: true } },
        notes: 'Branch-owned. code optional and nullable: OMITTED or `null` -> the server mints the next free CUST-<NNN> for that branch, and `null` is the exact value the Android form sends when the operator left the field alone, so it means "generate", never "write a null code". The counter is per branch and is read as MAX(numeric suffix), so an operator-typed code like CUST-B19B92D1 sitting in the branch is SKIPPED rather than parsed — do not assume every row matches CUST-<digits>, and do not assume the new code is 001. An explicit code is still validated (letters/digits/dashes, upper-cased, must start with a letter or digit — 123456789 is a 400, never silently coerced) and a per-branch duplicate is 409. name is required, phone optional and normalised to canonical 08xx or 400. isMember defaults to false and is what makes the customer eligible for loyalty slots and the LOAD promo. The same allocation runs on POST /api/orders { becomeMember: true } for a walk-in, so both routes hand out codes from one sequence. Update: PUT /api/customers/:id; retire: PATCH /api/customers/:id/status {status: INACTIVE}.',
      },

      pelanggan_update: {
        url: BASE + '/api/customers/:id',
        method: 'PUT',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': customerBranch.id },
          body: { code: null, name: 'Bu Sari Wulandari', phone: '<phone>', address: 'Jl. Melati No. 4', notes: 'langganan bulanan', isMember: true },
        },
        notes: 'Partial: at least one of code/name/phone/address/notes/isMember, else 400. code is nullable here too — `null` (or omitting it) leaves the existing code untouched, only a real string changes it. A real code is unique PER BRANCH (409) and upper-cased; the uniqueness probe excludes the row being edited. phone is normalised to canonical 08xx or 400. isMember flips member status, which is what makes the customer eligible for loyalty slots and the LOAD promo — turning it off does not erase the counters already earned. Branch comes from the session or X-Branch-Id; a customer from another branch is 404, never 403. This route never deletes anything: the customer row is permanent, and the ONLY thing that can be taken away is the membership (DELETE /api/customers/:id/membership, which is a flag flip and still keeps the row).',
      },

      pelanggan_status: {
        url: BASE + '/api/customers/:id/status',
        method: 'PATCH',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': customerBranch.id },
          body: { status: 'INACTIVE' },
        },
        notes: 'body { status: ACTIVE|INACTIVE }. Retirement of the customer RECORD — nota, loyalty slots and LOAD counters stay intact, and a retired customer drops out of the kasir picker while old nota keep their name. This is a different axis from DELETE /api/customers/:id/membership: status is about whether the person is still a customer at all, isMember is about the loyalty card. A customer can be ACTIVE and not a member, and the till can still serve them. Foreign-branch customer is 404, never 403.',
      },

      /**
       * The ONLY destructive-looking customer route, and it destroys nothing:
       * it drops `is_member` and keeps the row.
       */
      pelanggan_membership_retire: {
        url: BASE + '/api/customers/:id/membership',
        method: 'DELETE',
        request: {
          header: { Authorization: 'Bearer <token>', 'X-Branch-Id': customerBranch.id },
          query: { force: '<true|false, default false>' },
        },
        response: trim(custMemberPublished),
        notes: 'Removes the MEMBERSHIP, not the customer. NO ROW IS DELETED: is_member flips to 0 and the customers row, its CUST-<NNN> code and every nota pointing at it survive — which is why the path ends in /membership and not /:id. Consequence for the Android client: a nota from before the removal still resolves its customerId AND still prints the name snapshot taken at creation (orders.customer_name), so a LATER customer with the same name never inherits the old nota, and nothing needs to be re-printed. data.customer is the updated row (isMember false); data.forfeited reports what stops being redeemable right now — loadRewards (unused LOAD rewards) and loyaltyFreeSlots (free nota the punch-card still owes). Those counters are NOT stored: they are derived from orders, so re-enrolling the same person (PUT /api/customers/:id {isMember:true}, or becomeMember:true on the next nota) brings every number back exactly as it was. 409 while any reward is still redeemable, naming both counts, e.g. "Cuki still holds 1 unused LOAD reward(s) and 3 loyalty free nota(s). Redeem them first, or repeat with ?force=true to forfeit them." — force=true means the operator accepts the loss and the response then reports what was given up. The guard only counts what is redeemable TODAY, so with the LOAD promo switched off a stored reward is neither offered nor forfeited. `force` is parsed literally: only "true" or "false", anything else is 400 (Boolean("false") is true, and a silently forced forfeit is unrecoverable). A customer who is not a member answers 409 "there is no membership to remove". Requires canDelete on the `customers` menu (ADMIN_CABANG and above), not canUpdate — the edit form can still UNCHECK isMember for the harmless direction, this route is the one that takes something away. Foreign-branch customer is 404, never 403.',
      },

      loyalty_settings: screen('/api/loyalty-settings', 'GET', { header: { Authorization: 'Bearer <token>' } }, loyaltySettings.json),

      loyalty_set: {
        url: BASE + '/api/loyalty-settings',
        method: 'PUT',
        request: { header: { Authorization: 'Bearer <superadmin token>' }, body: { freeEvery: 10 } },
        notes: 'Owner (superadmin) only. freeEvery = one free nota per N qualified member orders.',
      },

      loyalty_member: loyalty ? screen('/api/customers/:id/loyalty', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': customerBranch.id } }, loyalty.json) : undefined,

      '_loyalty_rules': [
        'qualified order = customerId set + LUNAS + PICKED_UP + not free',
        'freeSlotsAvailable = floor(qualifiedCount / freeEvery) - consumedFreeNotas(non-cancelled)',
        'useFree=true order: ALL items priced 0, total 0, LUNAS + PICKED_UP immediately, admin/superadmin only (kasir 403)',
        'void approved on a free nota returns the slot automatically',
      ].join('; '),

      // ---- LOAD promo (Wave 13) ----
      load_promo_settings: screen('/api/load-promo-settings', 'GET', { header: { Authorization: 'Bearer <token>' } }, loadPromoSettings.json),

      load_promo_set: {
        url: BASE + '/api/load-promo-settings',
        method: 'PUT',
        request: { header: { Authorization: 'Bearer <superadmin token>' }, body: { isActive: true, paidLoadsBefore: 5, rewardAmount: '10000.00' } },
        notes:
          'Owner (superadmin) only — a branch admin is 403 even holding canUpdate. Every field optional, at least one required, unknown fields rejected. ' +
          'paidLoadsBefore is the DYNAMIC threshold: 5 = five paid loads then the sixth free, 9 = every tenth load free. Nothing is hardcoded server-side. ' +
          'rewardAmount is a FIXED NOMINAL rupiah amount (never a percentage), capped at the REMAINING BALANCE OF THE CHOSEN LINE (its grossAmount minus its own catalogue promo), never at that line unit price — with qty above 1 the two differ and only the balance is right: a 10.000 reward on 3 x 7.000 = 21.000 takes the whole 10.000 and leaves 11.000. A line can therefore never go negative, and whatever does not fit is FORFEITED rather than carried to a sibling line. ' +
          'At most ONE reward per nota, attached to the LOAD line and never spread across the other lines. ' +
          'MEMBERS ONLY: a walk-in or non-member never accrues and never gets a reward. ' +
          'Ships DISABLED (isActive false) — the promo does nothing until this endpoint turns it on.',
      },

      load_promo_member: loadPromoMember ? screen('/api/customers/:id/load-promo', 'GET', { header: { Authorization: 'Bearer <token>', 'X-Branch-Id': customerBranch.id } }, loadPromoMember.json) : undefined,

      '_load_promo_rules': [
        'only services.unit_type = LOAD lines count; qty is whole loads — a fractional qty on a LOAD line is 400 ("sold per machine load"), so qty 2.5 never reaches this logic',
        'totalLoads = SUM(order_items.qty) over LOAD lines of non-CANCELLED notas for this customer in this branch',
        'rewardsEarned = totalLoads >= paidLoadsBefore ? floor((totalLoads - paidLoadsBefore) / (paidLoadsBefore + 1)) + 1 : 0',
        'rewardsUsed = COUNT(order_items with discount_amount > 0) on those same notas (max 1 reward per nota)',
        'rewardsAvailable = max(0, rewardsEarned - rewardsUsed)',
        'members only: customerId set AND customers.is_member = 1, otherwise every counter is 0',
        'a voided (CANCELLED) nota leaves both counts at once, so the reward returns by itself',
        'isActive false means the promo is off everywhere; the client hides the block',
        'WHICH line the reward lands on is decided by the SERVER, not by the client: highest grossAmount (qty x unitPrice, BEFORE any discount) among LOAD lines that still owe something after their own catalogue promo; tie -> higher unitPrice; tie -> earliest line in the request array. Ranking by unitPrice alone or by qty alone picks a different line once the lines differ in both',
        'the cut is min(rewardAmount, that line grossAmount - its catalogue promo) — the LINE BALANCE, not the unit price. On 3 x 7.000 = 21.000 a 10.000 reward applies all 10.000; a unit-price cap would have wrongly applied 7.000',
        'the residue above the line balance is FORFEITED, never moved to a sibling line: one reward, one line',
        'this GET is a PREVIEW ONLY. The balance is re-derived and the customer row locked FOR UPDATE inside the create transaction, so a nota closed on another till between this read and the create changes the answer. The AUTHORITATIVE outcome is in the create response: items[].discountLabel (POTONGAN LOAD KE-<n>, null when nothing landed) and orders.discount',
        'if a reward lands that this preview did not show and the cashier already collected the full price, the create is 400 ("payments add up to X but the nota totals Y") — resend with the extra cash as tenderedAmount so it comes back as change, or as a smaller amount',
      ].join('; '),
    },
  };

  // drop undefined screens (no data to sample)
  for (const k of Object.keys(contract['API CONTRACT FOR MOBILE'])) {
    if (contract['API CONTRACT FOR MOBILE'][k] === undefined) delete contract['API CONTRACT FOR MOBILE'][k];
  }

  const out = path.join(__dirname, '..', 'docs', 'apicontractMobile.json');
  fs.writeFileSync(out, JSON.stringify(contract, null, 2));
  console.log('written:', out, fs.statSync(out).size, 'bytes');

  // The shift fixture cannot be left behind — its window would block the next
  // run's create — and the DB handle opened to drop it keeps the event loop
  // alive, so the process has to close it explicitly or the run hangs.
  await dropShiftFixture();
  await require('../dist/config/database').prisma.$disconnect();
})().catch((e) => { console.error(e); process.exit(1); });
