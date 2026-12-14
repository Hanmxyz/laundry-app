# Laundry Istiqomah — Android API Contract

Version 1.0 — 2026-11-30. Derived from the decompiled Android client
(`app-debug.apk`, package `com.projek.laundry_istiqomah`) and the laundry-api
implementation (waves 1–6). The app is currently 100% offline (Room); this
contract is the target API for the online rewrite of the client.

## 1. Conventions

- **Base URL**: `http://<host>:3100/api`
- **Auth**: `Authorization: Bearer <accessToken>` on every route except
  `POST /auth/login`. Token comes in the login JSON BODY (Android cannot read
  httpOnly cookies). Refresh via `POST /auth/refresh` with the refreshToken.
- **Branch context**: the login session carries the user's branch. An
  ALL-scope (central office) user MAY pass `X-Branch-Id: <id>` to act on a
  branch; a BRANCH-scoped user's `X-Branch-Id` is ignored.
- **Response envelope (success)**:

```json
{ "success": true, "message": "...", "data": { }, "meta": { "page": 1, "limit": 20, "total": 42, "totalPages": 3 } }
```

- **Response envelope (error)**:

```json
{ "success": false, "error": { "code": "VALIDATION_ERROR", "message": "human readable" } }
```

- **HTTP codes**: 400 validation / bad id, 401 auth, 403 permission,
  404 not found OR cross-tenant (a 403 would confirm existence), 409 conflict
  (duplicate pending request, closed shift, duplicate name).
- **Money** is ALWAYS a decimal string (`"8000"`, `"6000.5"`) — never a JS
  float. Quantities: `KG` may be fractional (`"2.5"`), every other unit is a
  whole number.
- **List routes** accept `?page=&limit=&search=` where noted.

## 2. Screen-to-endpoint map (Android → API)

| Android screen (flow) | Room entity (source of truth) | API endpoint(s) |
|---|---|---|
| LoginActivity | PenggunaEntity | `POST /auth/login`, `GET /auth/me` |
| MainActivity / cabang | CabangEntity | `GET /branches` |
| Daftar layanan (kasir) | LayananEntity | `GET /services` + `GET /services/prices/resolved` |
| Harga outlet | HargaOutletEntity | `GET /services/prices`, `PUT /services/prices` |
| Shift (pilih shift aktif) | ShiftEntity | `GET /shift-templates` |
| Buat nota (kasir) | NotaEntity + BarisNotaEntity | `POST /orders` |
| Detail nota / list nota | NotaDenganBaris | `GET /orders`, `GET /orders/:id`, `GET /orders/:id/receipt` |
| Bayar / tambah bayaran | NotaEntity.dibayar, metode | `POST /orders/:id/payments` |
| Status produksi | NotaEntity.statusProduksi | `PATCH /orders/:id/status` |
| Piutang (bayar belakangan) | NotaEntity.statusBayar | `GET /receivables` |
| PermintaanBatal (void) | PermintaanBatalEntity | `POST /orders/:id/void-requests`, `GET /void-requests`, `POST /void-requests/:id/decide` |
| Pengeluaran | PengeluaranEntity | `GET /expenses`, `POST /expenses`, `PATCH /expenses/:id/status` |
| TutupKasir | TutupKasirEntity | `GET /reports/shift-recap`, `POST /shift-closures` |
| RekapShift | computed | `GET /reports/shift-recap`, `GET /shift-closures` |
| Stok (sabon/downy) | (shelf counts) | `GET /branch-stocks`, `PUT /branch-stocks` |
| Mutasi koin | (machine drawer) | `GET /coin-movements`, `GET /coin-movements/balance`, `POST /coin-movements` |
| Promo | (app Promo entity) | `GET /promos`, `POST /promos`, `PUT /promos/:id`, `PATCH /promos/:id/status` |
| Riwayat harga | PerubahanHarga | `GET /price-histories` |
| Pelanggan | DaftarMember | `GET /customers` (`?search=` combined name/phone/code, `?isMember=`), `POST /customers`, `PUT /customers/:id`, `PATCH /customers/:id/status` |
| Member (loyalty participants) | DaftarMember (filter member) | `GET /customers?isMember=true`; member = `customers.is_member` — free slots accrue for members only. Auto-join: `POST /orders` with `becomeMember: true`. |
| Member gratis (loyalty counter) | computed from notas | `GET /customers/:id/loyalty`, `GET /loyalty-settings`, `POST /orders` with `useFree` |

## 3. Endpoint reference

### 3.1 Auth

`POST /auth/login` — body `{ email, password }` →
`data: { token, refreshToken, user: { id, name, email, roleName, scopeType, branchId, branches? } }`.
`data.branches` is the profile switcher list for ALL-scope users.
`POST /auth/refresh` — `{ refreshToken }`. `POST /auth/logout` — invalidates
the whole token family. `GET /auth/me` — session user.

### 3.2 Catalogue (central, read for everyone / write superadmin)

- `GET /services` — every ACTIVE service: `{ id, code, name, category, unitType, price, tracksStock, minStock, coinOut, durationMin, sortOrder, isActive }`. `?isActive=false` reveals retired rows.
- `GET /categories`, `GET /units` — pickers.
- `POST/PUT/PATCH /services(/:id)(/status)` — central office only (superadmin).
- `GET /promos` — active promos; `?status=INACTIVE` reveals retired.
  `{ id, name, type: 'PERSENTASE'|'JUMLAH', value, targetType: 'LAYANAN'|'KATEGORI', targetRef, days: ['MON'..], timeStart, timeEnd, dateStart, dateEnd, isActive }`

### 3.3 Branch prices (HargaOutlet)

- `GET /services/prices` — this branch's overrides: `{ serviceId, price, updatedAt }`
- `PUT /services/prices` — body `{ serviceId, price }` upserts THIS branch's override (branch admin).
- `GET /services/prices/resolved` — **the kasir price screen in one call**:
  every ACTIVE service with `{ serviceId, code, name, category, unitType, basePrice, price, overridden }` where `price` = override ?? base.
- `GET /price-histories?serviceId=` — append-only audit rows
  `{ serviceId, branchId|null, oldPrice, newPrice, effectiveAt }`. NULL branch = base price change.

### 3.4 Shifts

- `GET /shift-templates` — this branch's shifts:
  `{ id, name, startTime: 'HH:MM', endTime: 'HH:MM', aktif: isActive }`.
  Midnight-crossing shifts (end < start) are legal.
- `POST/PUT/PATCH /shift-templates(/:id)(/status)` — branch admin.

### 3.5 Orders (nota) — core flow

`POST /orders` — body:

```json
{
  "customerName": "Bu Siti",
  "customerPhone": "0812-3456-7890",
  "customerAddress": "Jl. Melati 12, Paiton",
  "items": [
    { "serviceId": 12, "qty": "2.5", "unitPrice": "8000", "notes": null }
  ],
  "payments": [ { "method": "CASH", "amount": "10000" } ],
  "discount": "0",
  "notes": "cabutan",
  "useFree": false,
  "becomeMember": true
}
```

- `becomeMember` (optional boolean, Wave 11) — the kasir "mau jadi member"
  checkbox. With a WALK-IN (no `customerId`): the server creates the customer
  row in the same transaction (auto `CUST-NNN` code, `isMember: true`) and
  links it as the nota's `customerId`. With an existing `customerId`: flips
  that customer to member in the same transaction. Not combinable with
  `useFree` on a fresh walk-in — a brand-new member has no qualified orders
  yet, so the free-slot 400 fires (correct behavior).

- The shift is resolved SERVER-SIDE from the Jakarta clock — never send a shift
  id. The schema is strict: an unknown key (including a legacy
  `shiftTemplateId`) is a 400.
- `customerPhone` (optional) is the number to WhatsApp, stored as a SNAPSHOT on
  the nota. Send it for a walk-in (`customerName`, no `customerId`) — that is
  the only place the number can live. With a registered `customerId` the server
  copies `customers.phone` when the field is omitted, and an explicit
  `customerPhone` overrides it. Accepted as `08xx`, `628xx` or `+628xx` and
  normalised to one canonical `08xx` form (`0812-3456-7890` -> `08123456789`);
  an implausible number is a 400 `VALIDATION_ERROR` on `customerPhone`. Absent
  and unknown -> `null`.
- `customerAddress` (optional) is the delivery/pickup address, stored as a
  SNAPSHOT on the nota for exactly the same reasons as `customerPhone`: a
  walk-in has no customer row to read it from, and a reprint must keep the
  address that was actually used. With a registered `customerId` the server
  copies `customers.address` when the field is omitted, and an explicit
  `customerAddress` overrides it. Trimmed and capped at 500 characters (the
  same cap as the customer form) — anything longer is a 400 `VALIDATION_ERROR`
  on `customerAddress`. An empty or whitespace-only string is stored as `null`,
  never `""`. `GET /orders` and `GET /orders/:id` return `customerAddress`;
  `/orders/:id/receipt` exposes the same snapshot as `receipt.customer.address`
  (and `POST /orders/preview` as `customer.address`), so the nota can be
  printed from the order alone.
- `unitPrice` is the device's display price — the server compares it with the
  EFFECTIVE price (override + promo-aware) and 400s on mismatch ("refresh the
  price list").
- Promo resolution is server-side: winning promo per line, post-promo
  `unitPrice`/`subtotal` snapshots. `discount` field = manual + accumulated
  promo discounts.
- `useFree` (Wave 7, loyalty): `true` redeems a loyalty free slot for
  `customerId` — requires a registered customer, FORBIDS `payments` (400),
  and is allowed only for a superadmin or a role with `loyalty canUpdate`
  (kasir 403). The nota is full-nota free: every line priced 0, `total` 0,
  `isFree: true`, `statusProduksi: PICKED_UP` with `pickedUpAt` stamped, and
  LUNAS by construction (bb = 0). 400 `No free slot available` when the
  customer has no redeemable slot.
- Instant-DONE (self-service): a nota whose lines contain NO shop work — no
  `FULL_SERVICE` and no `EXPRESS` line (`SELF_SERVICE` is washed by the
  customer; `ITEM` lines are accessories) — is written `statusProduksi: DONE`
  with `finishedAt` stamped at creation: the shop skips the production queue
  because there is nothing to produce. The kasir PATCHes `PICKED_UP` when the
  customer walks out (`DONE` -> `PICKED_UP` is already legal, no extra step).
  A mixed nota (any `FULL_SERVICE`/`EXPRESS` line) follows
  `RECEIVED` -> `PROCESSING` -> `DONE` -> `PICKED_UP` as before.
- Response `data`: order with `code` (`IST-YYYYMMDD-NNN`), `statusBayar`
  (LUNAS / BAYAR_BELAKANG), `statusProduksi` (RECEIVED→PROCESSING→DONE→PICKED_UP),
  `customerName`, `customerPhone` (normalised `08xx` or `null` — use it to build
  the WhatsApp link: `https://wa.me/62<number without the leading 0>`), items,
  payments. `GET /orders` and `GET /orders/:id` return the same `customerPhone`;
  `/orders/:id/receipt` also carries it inside `order` — and for a walk-in
  `receipt.customer` is `null` while `receipt.order.customerPhone` still holds
  the number, so the WhatsApp button works either way.

- `paidAmount` is the money APPLIED to the bill — it is NOT the cash received.
  Cash received is `tenderedAmount`; `changeAmount` is the change (kembalian)
  handed back. Both order-level figures are CASH-ONLY aggregates over the
  nota's payments: `null` when the nota has no CASH payment at all, so a
  QRIS-only nota has no change to print. Every `payments[]` row also carries
  its own `tenderedAmount` / `changeAmount` (`null` for QRIS).
- `cashierName` (on `GET /orders`, `GET /orders/:id`, the create / settle /
  status responses and `/receipt`) is the display name of the account that
  wrote the nota — the same actor as `createdById`. `payments[].receivedByName`
  names whoever took that particular payment. A name is `null` when the
  account is gone; the id is still there.
- A nota may be written with NO payment at all: send `payments: []` (or omit
  it) and `bbAmount` equals `total` (belum bayar). Settle it later with
  `POST /orders/:id/payments`. Underpayment is allowed and leaves a
  receivable; overpayment is refused (400) — the extra cash belongs in
  `tenderedAmount`, never in `amount`.

Other routes: `GET /orders` (list, filters date/status), `GET /orders/:id`,
`GET /orders/:id/receipt`, `POST /orders/:id/payments`
`{ method, amount, tenderedAmount?, reference? }`,
`PATCH /orders/:id/status` `{ status }`, `GET /receivables`.

### 3.6 Void (PermintaanBatal)

- `POST /orders/:id/void-requests` — body `{ reason }`. Kasir. 409 if a
  PENDING request exists or the order is CANCELLED/PICKED_UP.
- `GET /void-requests?status=PENDING` — branch scoped.
- `POST /void-requests/:id/decide` — body `{ decision: 'APPROVED'|'REJECTED' }`.
  Owner-equivalent. The requester cannot decide their own request (403).
  APPROVED → order CANCELLED + `voidedAt` stamped; stock and coins restored
  automatically.

### 3.7 Expenses (Pengeluaran)

- `GET /expenses?from&to&category` — paginated, branch scoped.
- `POST /expenses` — `{ category, amount, note }` (free-text category:
  LISTRIK/AIR/GAS/GAJI/LAINNYA). Kasir may create. To buy stock, send
  `kind: 'RESTOCK'` with `items` instead of `amount` — see below.
- RESTOCK items: two price modes per line, EXACTLY ONE of
  `unitCost` (per-unit price; subtotal = quantity x unitCost) or `totalCost`
  (line total off the supplier receipt; subtotal = totalCost exactly, no
  per-unit rounding). Mixed freely across lines. Both or neither is a 400
  `send either unitCost or totalCost for serviceId <id>`. `totalCost` must be
  > 0. `amount` is derived: sum of line subtotals, never sent (400 otherwise).
  The `unitCost` echoed for a totalCost line is a rounded estimate
  (totalCost / quantity); read-back subtotals recompute from it, so the header
  `amount` is the authoritative money.
- `PATCH /expenses/:id/status` — `{ status: 'INACTIVE' }` voids the row.

### 3.8 Reports + closures (RekapShift / TutupKasir)

- `GET /reports/shift-recap?date=YYYY-MM-DD&shiftTemplateId=N` —

```json
{ "date": "2026-11-30", "shift": { "id": 3, "name": "Pagi" },
  "cash": "150000", "qris": "50000", "receivable": "20000",
  "expenses": "5000", "orderCount": 12,
  "perCashier": [ { "userId": 5, "name": "Kasir A", "cash": "100000", "qris": "0", "orderCount": 8 } ] }
```

- `POST /shift-closures` — body `{ businessDate, shiftTemplateId, physicalCash? }`.
  The server RECOMPUTES the recap and freezes it; `variance = physicalCash -
  cash` server-side. 409 duplicate (branch,date,shift). Immutable — no PUT/DELETE.
- `GET /shift-closures?from&to`, `GET /shift-closures/:id`.

### 3.9 Stock + coins

- `GET /branch-stocks` — this branch's shelf:
  `{ serviceId, name, quantity, minStock, status: 'AMAN'|'MENIPIS'|'HABIS' }`
- `PUT /branch-stocks` — `{ serviceId, quantity }` sets the count (opname).
- Sales of tracksStock services auto-decrement; approved voids auto-restore.
- `GET /coin-movements?from&to&type` — ledger; `GET /coin-movements/balance` —
  signed sum. `POST /coin-movements` `{ type, quantity, note }` for manual
  entries (PANEN_COIN_BOX, KOMPENSASI_MESIN_RUSAK, BELI_SUPPLIER,
  KOREKSI_AUDIT). `JUAL` is system-generated only → 400 on manual POST.
  Selling a coinOut service auto-writes the JUAL movement.

### 3.10 Customers (DaftarMember)

`GET/POST /customers`, `GET/PUT /customers/:id`, `PATCH /customers/:id/status`
— branch-scoped: `{ id, name, phone, isMember, isActive }`.

- `isMember` (boolean) — Wave 11: a MEMBER is a recorded loyalty participant
  (free slots accrue only for members). A plain customer exists only so the
  kasir screen can autofill name/phone on a nota. `POST`/`PUT` accept an
  optional `isMember`; all pre-Wave-11 rows were backfilled to `true`.
- `GET /customers?isMember=true|false` — the Android "pelanggan > member"
  menu filter.
- `GET /customers?search=<term>` — ONE combined search box: the term matches
  `code`, `name` OR `phone` (contains). Searching the phone tail digits
  (`787`) finds the customer. The Android display "Nama(787)" is CLIENT-side
  formatting — the API always returns `name` and `phone` as separate fields.

### 3.11 Loyalty (nota gratis member)

- `GET /loyalty-settings` — the global punch-card threshold (any role with
  `loyalty` read; the kasir customer screen needs it):
  `{ id: 1, freeEvery, updatedAt, updatedBy }`.
- `PUT /loyalty-settings` — `{ freeEvery }` (integer >= 1). Central office
  only: `superAdminOnly` on top of `loyalty canUpdate` — a branch admin gets
  403 even holding the grant.
- `GET /customers/:id/loyalty` — the live counter for one customer
  (branch-scoped, 404 outside the caller's branch):

```json
{ "customerId": 7, "qualifiedCount": 5, "freeEvery": 2, "freeSlotsAvailable": 2 }
```

- Slot formula: `max(0, floor(qualifiedCount / freeEvery) − consumedSlots)`.
  A qualified order = the customer's nota that is paid in full (bb = 0),
  `PICKED_UP`, and NOT itself free. A consumed slot = a free nota that is not
  CANCELLED (an approved void returns the slot naturally).
- Redeeming = `POST /orders` with `useFree: true` (see 3.5). Full-nota only —
  there is no partial free line. The free nota is `PICKED_UP` + LUNAS by
  construction (total = paid = bb = 0).

## 4. Status vocabularies

- Order `statusProduksi`: `RECEIVED | PROCESSING | DONE | PICKED_UP | CANCELLED`
- Order `statusBayar`: `LUNAS | BAYAR_BELAKANG` (bb = total − paid)
- Payment `method`: `CASH | QRIS`
- Void decision: `PENDING | APPROVED | REJECTED`
- Expense status: `ACTIVE | INACTIVE`
- Stock status: `AMAN | MENIPIS | HABIS`
- Coin movement type: `JUAL | PANEN_COIN_BOX | KOMPENSASI_MESIN_RUSAK | BELI_SUPPLIER | KOREKSI_AUDIT`
- Promo type: `PERSENTASE | JUMLAH`; target: `LAYANAN | KATEGORI`

## 5. Notes for the Android rewrite

- The Room entities map 1:1 to API resources — keep them as the offline cache
  schema; sync via these endpoints.
- Money is Long (rupiah, whole) in Room but decimal strings on the wire —
  convert at the DTO layer, never store a float.
- The login screen should call `GET /shift-templates` and
  `GET /services/prices/resolved` after login and cache both for the kasir
  flow; `POST /orders` validates `unitPrice` against the same resolution.
- Void approval, shift closure and price overrides are owner screens; the
  kasir account gets 403 on their write routes by design.
