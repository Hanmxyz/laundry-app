# laundry-api (BE) — [CC] entry point

> Mirrors AGENTS.md. If the two ever disagree, AGENTS.md wins.

## Overview
Multi-branch laundry POS backend API — Express 5 + TypeScript 5 + Prisma 7 (`@prisma/adapter-mariadb`) + MySQL 8.4, managed with npm — serving an Android client. The central office provisions branch accounts, each branch runs its own shifts/orders/payments/stock, and the central office monitors every branch by switching a branch "profile" (`X-Branch-Id`). Clean Architecture in three layers: domain (entity + zod validation + repository INTERFACE + usecase) → data (Prisma repository implementations in `src/data/db/`) → presentasion (Express handlers + routers).

## Commands
- Setup: `npm install`
- Generate the Prisma client: `npx prisma generate` (alias `npm run db:generate`) — run after EVERY schema change
- Dev: `npm run dev` (tsx watch src/server.ts, port 3100)
- Build: `npm run build` (tsc → dist/)
- Start built: `npm start` (node dist/server.js)
- Type check: `npx tsc --noEmit`
- Tests: `npm test` (vitest run)
- Seed: `npm run db:seed` (idempotent; needs `SEED_SUPERADMIN_EMAIL`, `SEED_SUPERADMIN_PASSWORD`, `SEED_ADMIN_PASSWORD`)
- RBAC grants: `npm run rbac:seed` (`npx tsx scripts/rbac/seed-rbac.ts`) — apply the grant matrix, reconciling removals; add `--dry-run` to preview. `npm run rbac:verify` asserts the DB equals the matrix exactly.
- Tenant-scope audit: `npm run audit:scope` (`node scripts/audit/audit-tenant-scope.js`) — exits 1 if a non-global table lacks an indexed, non-nullable `branch_id`. Add `--json` for machine output.
- Apply a migration: `bash scripts/migrations/apply-<name>.sh` — the script's pre-flight REFUSES to re-apply
- **FORBIDDEN:** `prisma migrate dev`, `prisma db push`, `prisma migrate reset`. The `laundry_db` database is UNMANAGED — DDL is hand-written SQL in `prisma/migrations/<timestamp>_<name>/migration.sql`, applied by a guarded script and recorded with `npx prisma migrate resolve --applied <name>`.

## Conventions
- Layers: `src/domain/<module>/` (usecase + zod validation + repository INTERFACE), `src/data/db/<module>Repository.ts` (Prisma implementation), `src/presentasion/http|routers/` (handlers + routers wiring usecase + repo). A usecase must NEVER import PrismaClient.
- `presentasion` keeps the intentional historical typo — do not rename it.
- Validate every payload with zod via `src/middleware/validate.ts`.
- Response envelope: `{ success, message, data, meta? }` through `successResponse(res, data, msg)` (`src/utils/response.ts`); errors: `{ success: false, error: { code, message } }` with `meta { page, limit, total, totalPages }` on lists.
- Money is `DECIMAL`: `String()`/`Number()` a Decimal before serializing; `BigInt.prototype.toJSON` is patched in `src/server.ts`.
- `branchId` is never trusted from the client — scope comes from the authenticated session.
- All file content is English: code, comments, docs, filenames, commit messages.

## Authorization + tenant scoping
- `MENU_KEYS` in `src/domain/permissions/menus.ts` is the SINGLE source of truth for permission keys. `checkPermission(menu, action)` fails LOUDLY on an unknown key — a typo must never become a silent 403. Add new keys there first.
- Guards: `checkPermission('x','canRead')` = authenticate + per-resource/action grant from `role_menu_grants`. `req.user.isSuper` (the role row's `is_super` flag, NEVER a role name) bypasses. No linked role = fail closed.
- `resolveScope` (`src/middleware/branchScope.ts`) derives `req.effectiveBranchId` + `req.baseWhere` from the SESSION. A BRANCH-scoped user's `?branchId` / `X-Branch-Id` is ignored entirely, and a BRANCH user with a null `branchId` is refused. Only a `scope_type = ALL` user may pick a branch via `X-Branch-Id` (or `?branchId`); an unknown or non-numeric id is 400, never a silent fallback.
- Central-office profile switching = one login, then `X-Branch-Id` per request. No token swapping, no impersonation.
- `PUSAT_AUDITOR` is `scope_type = ALL` + read-only (no create/update/delete grants anywhere). Routes that move central counters must ALSO carry `superAdminOnly`, so a grant handed out through the RBAC screen cannot reopen a closed hole.
- `tokenVersion` is checked on every request: `logout` increments it, which invalidates every previously issued access token.

## RBAC seeding + tenant scope
- The grant matrix is ONE exported const (`RBAC_MATRIX` in `src/seed/rbac.ts`), built from `MENU_KEYS`. NEVER hardcode a menu key name anywhere — import the registry (`src/domain/permissions/menus.ts`); a key that is not in it can never match a guard, so the seeder refuses to write it and the audit reports it.
- The RBAC seeder RECONCILES, it does not just upsert: rows the matrix no longer grants for a role, and rows whose `menu` is not in `MENU_KEYS`, are DELETED and printed. A re-run is a no-op. Never seed grants with a bare upsert loop — a revoked grant would survive forever.
- `SUPER_ADMIN` holds NO grant rows (`is_super` bypasses `checkPermission`, so a row would mislead an RBAC screen); `PUSAT_AUDITOR` holds read on every key and zero write flags.
- **A new transactional table MUST carry `branch_id` NOT NULL, indexed (own index or the LEADING column of a composite), with an FK to `branches.id`.** `npm run audit:scope` fails otherwise. A nullable `branch_id` on transactional data is a WARN because such a row is invisible to every scoped query.
- A deliberately global table must be added to the audit's allow-list WITH a one-line reason — that is a design statement, not a convenience.

## Routes
- `POST /api/auth/login` → token in the JSON BODY (Android cannot read an httpOnly cookie) + cookie fallback; `data.branches` is the switcher list for ALL-scoped users.
- `POST /api/auth/refresh`, `POST /api/auth/logout`, `GET /api/auth/me`.
- `GET /api/branches`, `GET /api/users` — branch-scoped reads (`resolveScope`).
- `GET /api/users/:id` — branch-scoped; a row OUTSIDE the caller's scope is **404, not 403** (a 403 would confirm it exists elsewhere).
- `POST /api/branches` (superadmin) — provisions a branch AND its `ADMIN_CABANG` admin in ONE transaction.
- `PUT /api/branches/:id`, `PATCH /api/branches/:id/status` (superadmin).
- `POST /api/users` accepts an OPTIONAL `employeeId` that binds the account to an existing employee in the caller's branch (foreign branch → 404, already-linked → 409). `PUT /api/users/:id/password`, `PATCH /api/users/:id/status` — `resolveScope` + own-branch rule.
- `GET /api/roles` — read-only `[{ id, name, isSuper, scopeType }]` for the role picker. No role write side in this phase.
- `GET /api/units`, `GET /api/categories`, `GET /api/services` — GLOBAL catalogue reads; NO `resolveScope` (these tables carry no `branch_id`).
- `POST`, `PUT /:id`, `PATCH /:id/status` on those families — `superAdminOnly` ON TOP of `checkPermission`: the central office owns prices and the catalogue. Migration `20261126140000_master_catalogues` (`scripts/migrations/apply-20261126140000-master-catalogues.sh`).
- Catalogue retirement is `PATCH /:id/status` (ACTIVE/INACTIVE); NO `DELETE` route exists. Lists hide INACTIVE rows unless `?status=INACTIVE` (services: `?isActive=false`).
- Wave 5: the `products` table is RETIRED. Accessories (soap/softener/bags) are SERVICES with `category: 'ITEM'` and `tracksStock: true` (unit `SASET`); `tracksStock` on a non-ITEM service is a 400, and `minStock` is meaningful only when tracking. `order_items.service_id` is REQUIRED — one column, no dual reference.
- `:id` params are validated as positive integers → 400, never a Prisma crash.
- Orders and money (Phase 6): `GET|POST /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/receipt`, `POST /api/orders/:id/payments`, `PATCH /api/orders/:id/status`, `GET /api/receivables`. Branch-scoped; no `superAdminOnly`. `/receipt` is declared BEFORE `/:id` so Express does not read it as an id.

## Branch-owned master data (Phase 3B)
- `GET|POST /api/customers`, `GET|PUT /api/customers/:id`, `PATCH /api/customers/:id/status`; same five shapes for `/api/employees`. Migration `20261126160000_tenant_master_data` (`scripts/migrations/apply-20261126160000-tenant-master-data.sh`).
- These tables ARE branch-owned (`branch_id` NOT NULL, FK → `branches.id` ON DELETE RESTRICT), so unlike the catalogue they carry NO `superAdminOnly`: a branch admin manages its own shop, and the central office reaches them by selecting a branch with `X-Branch-Id`.
- **`code` is unique PER BRANCH** (`@@unique([branchId, code])`), not globally: Istiqomah and Paiton may each run a `CUST-001`. A duplicate inside one branch is 409; the same code in another branch is 201.
- **`branchId` is NEVER accepted from a payload** (`z.never().optional()`, same technique as `stock`). The target branch comes from the session: a BRANCH-scoped caller is pinned to its own branch, and an ALL-scoped caller must select one with `X-Branch-Id` or the create is a 400 — a record is never written without a branch.
- **A row outside the caller's scope is 404, not 403**, on GET, PUT and PATCH status alike. A 403 would confirm the id exists in another tenant.
- `branchId` is NOT in any list's filter whitelist. It is the tenant selector and comes from `resolveScope`; whitelisting it would let `?branchId=<other>` stack on top of the injected scope.
- Phones are normalised to one canonical `08xx` form by `src/domain/shared/phone.ts` (`08xx` / `628xx` / `+628xx`), and an implausible number is a 400 rather than stored garbage. `employee.joinedAt` must not be in the future.
- `employees` is deliberately NOT `users`: an employee is a person on the payroll who may never log in (Kasir Rina exists with no account), while a `User` is a login credential. **The link is OPT-IN, not automatic**: `POST /api/employees` accepts an optional `account` block (`{ username, password?, roleId? }`) that provisions the login in the SAME transaction (`users.employee_id` is set to the new employee's id); omitting it creates the employee alone, exactly as before, and the 201 body is the bare employee row. `POST /api/users` can also attach an account to an existing employee via `employeeId`. `users.employee_id` is UNIQUE — one login per employee — and the default account role is `KASIR` resolved BY NAME when `roleId` is omitted.
- **The login identity is `username`, not email** (migration `20261206220000_user_username`, `scripts/migrations/apply-20261206220000-user-username.sh`). `users.username` is `VARCHAR(64) NULL UNIQUE` — nullable only because rows that predate the migration were backfilled from the email local-part; every account created through the API has one. `users.email` is now NULLABLE: a staff account needs no address at all. `POST /api/auth/login` takes `{ username, password }` and still accepts `{ email, password }` for those legacy accounts; when both are sent, `username` wins. One rule for the format lives in `src/domain/shared/username.ts` (3–32 chars, lowercase `[a-z0-9._-]`, starts and ends alphanumeric) and is the only place it is defined.
- The `account` block is **`.strict()`**: sending `email` inside it is a 400, not a silent strip. An account addressable two ways is an account whose login screen cannot be written, and a dropped `email` would answer 201 while the client believes it stored an address.
- A failed account provision rolls the employee row back with it: both inserts live in one `$transaction`, and the bcrypt hash is computed BEFORE the transaction opens (same decision as `POST /api/branches`). The temporary password is generated inside the repository and returned exactly once, in that 201 body.
- **Employee reads expose the link as DERIVED fields, not columns.** `EmployeeRecord` carries `hasAccount` (boolean), `accountId` (`users.id | null`), `accountUsername` (`users.username | null`) and `accountEmail` (`users.email | null`); none of the four exist on the `employees` table. They are composed from `users.employee_id`, which already has a UNIQUE index: a list page costs exactly ONE extra `user.findMany({ employeeId: { in: ids } })` merged in memory (`withAccountLink`), never a query per row. There is deliberately NO Prisma relation between `Employee` and `User` — a relation would force a foreign-key migration on an unmanaged database for a value the API can compose. Consequence to keep in mind: `employee_id` has no FK, which is why the delete path removes the login and the payroll row in one transaction rather than relying on a cascade.
- **When `employeeId` is supplied to `POST /api/users`, the employee is authoritative for `name` and `phone`.** Omitted → inherited from the payroll row; matching → accepted; different → 400 naming both values, because a silent override would hide a client bug (a stale list, the wrong row picked). This is the same rule the route already applied to an explicit disagreeing `branchId`. `name` is therefore OPTIONAL in the body schema, but the usecase still rejects a create with neither `name` nor `employeeId` (`name is required when employeeId is not supplied`) — a 400, not a 500.
- **Lifecycle is three routes, and none of them is a shortcut for another.** `PATCH /api/employees/:id/status` flips the payroll row AND the linked login (INACTIVE also increments `users.token_version`, so a token minted while the person was employed dies immediately instead of living out its 7 days). `PUT /api/employees/:id/password` resets the password addressed by EMPLOYEE id — the owner holds `employees.id`, not `users.id`, which is why `PUT /api/users/:id/password` is the wrong door for that screen — and returns `temporaryPassword` exactly once when the body is empty. `DELETE /api/employees/:id` is a HARD delete of both rows, refused with **409** as soon as the login has recorded anything (`expenses`, `shift_closures`, `coin_movements`, `void_requests`, `price_histories`, `branch_service_prices`, `loyalty_settings`), because a delete would null the audit trail; the answer there is deactivate, not purge. `canDelete` on the `employees` menu is the one place in the RBAC matrix that grants it (ADMIN_CABANG), and the guard lives in the domain layer. Foreign-branch employee → 404, never 403. Default lists hide INACTIVE rows unless `?status=INACTIVE`.

## Per-branch stock (Phase 4; re-pointed at services in Wave 5)
- `GET /api/branch-stocks`, `PUT /api/branch-stocks/:serviceId`, `GET /api/branch-stocks/movements`. Migration `20261127090000_branch_stock` (`scripts/migrations/apply-20261127090000-branch-stock.sh`); Wave 5 re-points `branch_stocks`/`stock_movements` at `services.id` (`20261130210000_service_stocks_coin_movements`).
- **Stock is MANUAL and per branch** (decision 11, hanz 2026-11-27). Each branch counts its own shelf; there is NO central warehouse pool and therefore no transfer step to derive a number from. `branch_stocks.quantity` is written directly.
- Manual is not unrecorded. Every write appends a `stock_movements` row with a SIGNED delta plus `quantity_before` / `quantity_after`, and the counter upsert and the movement insert commit in ONE transaction — a crash between them would leave a number no history explains.
- The database enforces the arithmetic: `CHECK (quantity_before + quantity = quantity_after)` and `CHECK (quantity <> 0)`. A hand-written INSERT that lies about the delta is rejected by MySQL (error 3819), not merely discouraged in code.
- `PUT` takes the ABSOLUTE count (`{ "quantity": 149 }`), never a delta — the operator transcribes the shelf exactly as the paper sheet's `Stok` column does. The service derives the delta.
- Re-submitting the quantity already on file is **200 with `changed: false` and NO movement row**. It is not an error, and a zero-delta ledger row would claim the shelf moved when it did not.
- First count is `OPENING`; every later manual correction is `ADJUSTMENT`. `SALE` is written by the order module, `RESTORE` by an approved void; `TRANSFER_IN` / `TRANSFER_OUT` remain for a future warehouse.
- `GET /api/branch-stocks` returns **every ACTIVE stock-tracked service** (`tracksStock = true`), not only the counted ones: uncounted pairs arrive as `quantity: 0, hasCount: false` so "we hold none" stays distinguishable from "nobody counted this yet". Each row also carries the derived `status` — HABIS (qty 0) / MENIPIS (qty <= minStock) / AMAN — plus `belowMinStock`.
- A stock read with **no branch is a 400**, never an aggregate. Quantities are not the same thing across branches, so summing them would invent a number that describes nothing. A BRANCH-scoped caller always has a branch; an ALL-scoped caller must send `X-Branch-Id`.
- `GET /api/branch-stocks/movements` is registered **BEFORE** `PUT /:serviceId` in the router — Express matches in declaration order, so the reverse would treat `movements` as a service id.
- Grants: `branchStock` is R for KASIR, RU for ADMIN_CABANG and GUDANG, R for PUSAT_AUDITOR (built from `MENU_KEYS`). A cashier reads the shelf but never edits the count — a sale moves stock through the order module, which will write its own `SALE` row.
- Seeding counts only fills counters that **do not exist yet**; an existing count is reported `(kept)` and left untouched, so `npm run db:seed` can never overwrite a real shelf count with a fixture number.
- IMPORTANT: every seed row is upserted by its business `code`, so the code in `src/seed.ts` must match the code the app already wrote in production. `ITEM_SERVICES` once carried an `ACC-SABUN` prefix left over from the dropped `products` table while the live row was `SABUN`; because the upsert key is `code`, re-running the seed created a SECOND Sabun and orphaned the old stock ledger instead of reconciling it. Verify a re-seed reconciles rather than duplicates: the run must print `SABUN=<n> (kept)` and `SELECT name FROM services GROUP BY name HAVING COUNT(*) > 1` must return nothing.

## Shift templates (Wave 2 — live shift windows)
- `GET /api/shift-templates`, `GET /api/shift-templates/:id`, `POST /api/shift-templates`, `PUT /api/shift-templates/:id`, `PATCH /api/shift-templates/:id/status`. Migration `20261130120000_shift_templates_live`.
- A `shift_template` is a NAMED TIME WINDOW per branch (`startTime`/`endTime` as `HH:MM`, midnight-crossing legal when `end < start`). The retired `shift_sessions` model — an OPEN/CLOSED row with an opname snapshot — is GONE: `orders.shift_id` and `payments.shift_id` now reference `shift_templates.id`, so a nota belongs to a shift WINDOW, not to a till session that must be opened first.
- The shift a nota lands in is resolved SERVER-SIDE from the Jakarta clock against the branch's templates — never sent by the client. `jakartaBusinessDate()` in `src/domain/shared/jakarta.ts` is the single date source.
- There is no "open the till" step any more, so a nota is refused only when no template covers the current time (409). Cash reconciliation moved to `POST /api/shift-closures` (Wave 4), which is a deliberate act, not a side effect of opening.
- Grants: `shiftTemplates` R for KASIR, CRU for ADMIN_CABANG, R for PUSAT_AUDITOR. Retirement is `PATCH /:id/status` — no DELETE.
- `shift_templates` is branch-owned (`branch_id` NOT NULL, indexed) — `npm run audit:scope` enforces it.


## Orders + payments (Phase 6)
- `GET /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/receipt`, `POST /api/orders`, `POST /api/orders/:id/payments`, `PATCH /api/orders/:id/status`, `GET /api/receivables`. Migration `20261128090000_orders_payments` (`scripts/migrations/apply-20261128090000-orders-payments.sh`).
- **A nota cannot exist outside a shift WINDOW.** `orders.shift_id` is `NOT NULL`, references `shift_templates.id`, and the server resolves the covering template from the Jakarta clock inside the transaction; with no template covering the current time the write is 409. That is the paper sheet's structure, and it is what makes the shift recap add up.
- `code` is `IST-YYYYMMDD-NNN`, numbered **per branch per business date** (`@@unique([branchId, businessDate, dailySeq])`, plus `@@unique([branchId, code])`). Two branches both print `-001`; the central office never sees them side by side because it always reads one branch through `X-Branch-Id`. A collision from two devices is retried on the unique index, not silently duplicated. (Wave 2 renamed the prefix from `LDR-YYMMDD-` to the IST shape the Android client prints.)
- **Every total is derived, never accepted.** `subtotal`, `total`, `paidAmount` and `bbAmount` are refused in the payload (strict schema) and computed server-side; the database re-checks them with `CHECK (total = subtotal - discount)` and `CHECK (bb_amount = total - paid_amount)`.
- **Orders carry a `customer_phone` SNAPSHOT** (`customerPhone` on the wire, `20261202100000_order_customer_phone`): `customers.phone` at order time, or a number the cashier typed in for a walk-in (`customer_id` NULL). It exists so the Android client can open a WhatsApp chat from a transaction — a walk-in has no customer row to join, and a reprint must keep the number that was actually used. An explicit payload value overrides the registered customer's number; absent/unknown is `null`.
- The line price is read from the CATALOGUE — or the branch OVERRIDE when one exists (Wave 6). A client may send `unitPrice`, but only the EFFECTIVE price is accepted — a stale price on the device is a 400, never a silent discount. `OrderItem.name` snapshots the catalogue name at order time so a later rename cannot rewrite history.
- Every line references a SERVICE (`order_items.service_id` NOT NULL; Wave 5 removed the product_id alternative). A line whose service has `tracksStock` deducts `branch_stocks` and files a `SALE` movement **in the same transaction as the nota**, so a nota can never exist without its stock leaving the shelf, and the shelf can never leave without a nota. A line whose service has `coin_out > 0` also feeds ONE auto-`JUAL` coin movement per nota (sum of `coin_out × qty`, signed negative, `order_id` linked).
- Quantity shape follows the unit: `KG` accepts decimals (3 dp), `ITEM`/`COIN` must be whole numbers. Money arithmetic is integer cents (`src/domain/shared/money.ts`) — `2.5 kg x 7,000` is exactly `17500`, not `17500.000000000002`.
- **BB is not a payment method.** `bbAmount` is derived as `total - paidAmount`; an unpaid remainder is settled by a later Payment row. Applying money above the remaining balance is 400, and the extra cash is expressed as `tenderedAmount` (change), so the ledger never records money nobody handed over. Omitting `tenderedAmount` on CASH means "exactly enough" — the column still records it, so the drawer arithmetic has no nulls.
- QRIS takes no `tenderedAmount` and produces no change — enforced by a `CHECK`, not only by the schema.
- Lifecycle: `RECEIVED -> PROCESSING -> DONE -> PICKED_UP`, with `RECEIVED -> DONE` allowed for express work. `PICKED_UP` and `CANCELLED` are terminal. `DONE` stamps `finishedAt`, `PICKED_UP` stamps `pickedUpAt`.
- **Instant-DONE (hanz):** a nota whose lines contain no FULL_SERVICE and no EXPRESS work (SELF_SERVICE-only, SELF_SERVICE + ITEM, or ITEM-only) is written `DONE` with `finishedAt` stamped at the same instant as creation — the customer washes it themselves, so the shop has no production queue entry. Mixed notas keep the RECEIVED chain. `useFree` still overrides everything (born PICKED_UP). The decision is made in the repository from the resolved lines' categories; DONE -> PICKED_UP already covers the hand-over.
- Cancelling restores accessory stock through an `ADJUSTMENT` movement and is **refused once money has been received** (409): there is no refund path in wave 1, and a cancel that silently keeps the cash is worse than an error.
- `GET /api/orders/:id/receipt` is the print contract: branch identity, items, payments and `balance {total, paid, remaining, fullyPaid}` normalised to two decimals. The backend does not render PDF or ESC/POS — the Android client prints.
- `receivables` is a VIEW over orders (`bbAmount > 0`, not cancelled), mounted separately at `/api/receivables` with its own menu key so the owner can see who owes what without being granted the ability to write notas.
- Grants: `orders` RCU for KASIR/ADMIN_CABANG, `payments` RC, `receivables` R. `PUSAT_AUDITOR` reads.

## Void requests + expenses (Wave 3)
- `POST /api/orders/:id/void-requests` — the cashier asks to void a nota (RECEIVED/PROCESSING only; one PENDING per order, enforced by locking the order row in the transaction — MySQL has no partial unique index). `GET /api/void-requests?status=`, `POST /api/void-requests/:id/decide`. Migration `20261130150000_void_expenses` (`scripts/migrations/apply-20261130150000-void-expenses.sh`).
- The void decision is NOT part of the OrderStatus chain. APPROVED flips the order to CANCELLED and stamps `orders.voided_at` + `orders.void_request_id` (UNIQUE, FK RESTRICT) in the same transaction — Wave 4's shift cash rekap excludes a voided order's payments. REJECTED leaves the order untouched and frees the one-PENDING slot.
- **A requester can NEVER decide their own request** (403), even with `canUpdate` on `voidRequests` — separation of duties lives in the usecase, not the grant matrix.
- `GET|POST /api/expenses`, `PATCH /api/expenses/:id/status` — Android Pengeluaran. Free-text category (LISTRIK/AIR/GAS/GAJI/LAINNYA, no lookup table), `amount DECIMAL(14,2) > 0` re-checked by a CHECK constraint, soft delete is `status=INACTIVE` — NO PUT, NO DELETE. Default list hides INACTIVE rows.
- Grants: `voidRequests` CRU for ADMIN_CABANG, CR for KASIR, R for PUSAT_AUDITOR; `expenses` CRU for ADMIN_CABANG, CR for KASIR, R for PUSAT_AUDITOR.

## Shift recap + shift closures (Wave 4)
- `GET /api/reports/shift-recap?date=YYYY-MM-DD&shiftTemplateId=N` (menu key `reports`) — Android RekapShift. Computed LIVE from raw data, nothing stored: CASH/QRIS sums from payments of non-voided orders, piutang from `orders.bb_amount`, ACTIVE expenses of the branch+date (expenses carry no shift link — Jakarta calendar day of `recorded_at`), plus a per-cashier breakdown grouped by `createdById`/`receivedById`. An ALL-scoped caller must select a branch (`X-Branch-Id`); a template from another branch is a 404.
- `POST /api/shift-closures {businessDate, shiftTemplateId, physicalCash?}` (menu key `shiftClosures`) — Android TutupKasir. The server RECOMPUTES the recap at close time and freezes it (snapshot JSON); client takings are never accepted. `variance = physicalCash - cash` is server-computed (NULL without a physical count). One closure per (branch, date, shift): UNIQUE index, a second close is a 409. `GET /api/shift-closures?from&to` (paginated), `GET /api/shift-closures/:id`. NO update/delete — closures are immutable history. Migration `20261130180000_shift_closures` (`scripts/migrations/apply-20261130180000-shift-closures.sh`).
- Grants: `shiftClosures` CR for KASIR, CRU for ADMIN_CABANG (read via read-all + canCreate), R for PUSAT_AUDITOR; `reports` R for KASIR/ADMIN_CABANG/PUSAT_AUDITOR.
- Recap money math is integer-cents accumulation — never float-sum a Decimal.

## Per-nota report + Excel export
- `GET /api/reports/shift-recap/export?from&to` (menu key `reports`) streams an `.xlsx` with TWO sheets. Sheet 1 `Rekap` is ONE ROW PER NOTA — `No. | TANGGAL | SHIFT | STAFF | CUSTOMER`, then one column per service SOLD in the range named `<Service Name> (<unit>)`, then `QRIS | CASH | BB`. Sheet 2 `Shift Recap` is the per-shift aggregate under the same column rule.
- `GET /api/reports/shift-recap-rows?from&to` is the JSON twin: the aggregate payload PLUS a `transactions` array, one object per nota with `quantities` keyed by service id. Money on the wire stays a STRING.
- IMPORTANT: the service-column set is derived from `order_items` IN THE RANGE, never from the service catalogue. The catalogue accumulates test-fixture services, so a catalogue-driven version emitted whole blocks of empty columns — a service with no sales must not produce a column at all.
- A CANCELLED nota is still listed. Its row is struck through and contributes 0 to QRIS/CASH/BB, but its quantities stay on the line because the goods did leave the shelf.
- `Tambah Koin` is fed by `coin_movements` (`type = JUAL`, `order_id` linked), NOT by an `order_item`. A `unit_type = COIN` service never gets a service column.
- Unit suffix comes from `services.unit_type`: `KG → kg`, `LOAD → load`, `SASET → saset`, `ITEM → pcs`, `COIN → koin`.
- The `JUMLAH` row uses Excel `SUM` formulas over the money columns ONLY; stock/qty columns are never summed.
- Report reads are branch-scoped like every other read: omitting `X-Branch-Id` as an ALL-scoped caller consolidates every branch, and rows then carry `branchId`/`branchName`.

## Stocks on services + coin ledger (Wave 5)
- Migration `20261130210000_service_stocks_coin_movements`. `branch_stocks` and `stock_movements` now key on `service_id` (unique `(branch_id, service_id)`); the `products` table is DROPPED and `order_items.product_id` is gone — one column, `service_id NOT NULL`.
- Accessories are SERVICES: `category = 'ITEM'`, `tracksStock = true`, unit `SASET`. `tracksStock` on a non-ITEM service is a 400 (zod refine + usecase guard), and `minStock` is meaningful only while tracking.
- Stock status is DERIVED, never stored: qty 0 → `HABIS`, qty <= `minStock` → `MENIPIS`, else `AMAN`.
- `stock_movements.type` gained `RESTORE`: `SALE` is written by order create, `RESTORE` by an approved void, `OPENING`/`ADJUSTMENT` by the count endpoints. Each row records before/after, so the ledger explains the shelf without replaying every nota.
- `coin_movements` (Android MutasiKoin) — signed `quantity` against the machine drawer: `BELI_SUPPLIER` positive, `JUAL`/`PANEN_COIN_BOX`/`KOMPENSASI_MESIN_RUSAK` negative, `KOREKSI_AUDIT` free-signed. `GET|POST /api/coin-movements`, `GET /api/coin-movements/balance` (sum), all branch-scoped. `POST` with `type: JUAL` is a 400 — that type is SYSTEM-generated (one per nota, `coin_out × qty`, `order_id` linked) and reversed by a positive `KOREKSI_AUDIT` when a void is approved. `/balance` is declared before `/` in the router.
- Grants: `coinMovements` CR for KASIR/ADMIN_CABANG, R for PUSAT_AUDITOR. `branchStock` unchanged.

## Promos + branch prices + price history (Wave 6)
- Migration `20261130230000_promos_prices`. Three tables: `promos` (GLOBAL, no `branch_id` — audit allow-listed with the reason that a promo applies to every branch equally), `branch_service_prices` (UNIQUE `(branch_id, service_id)`), `price_histories` (append-only, `branch_id NULL` = base/catalogue change).
- `GET|POST /api/promos`, `PUT /api/promos/:id`, `PATCH /api/promos/:id/status` — write side carries `superAdminOnly` ON TOP of `checkPermission`: a `canCreate` grant must not let a branch mint a marketing rule for every other branch. `type` is `PERSENTASE` (<= 100) or `JUMLAH` (rupiah, capped at the line), `target` is a service code (`LAYANAN`) or a category name (`KATEGORI`) validated against the live catalogue, plus day-of-week / time / date windows.
- **`?status=INACTIVE` must be CONSUMED before `buildWhereFilter`** — a `status` key reaching Prisma's `where` is an unknown argument and the query dies with an opaque 400. The filter is translated into `isActive` first (`promoRepository.findMany`).
- `GET|PUT /api/services/prices` (branch overrides) and `GET /api/services/prices/resolved` — the kasir price screen in ONE call: every ACTIVE service with `basePrice`, `price` (override ?? base) and `overridden`. The router is mounted BEFORE `/api/services`, or Express reads `prices` as a service id. `branchId` in the payload is refused (`z.never`) — scope comes from the session.
- `GET /api/price-histories?serviceId=` — read-only by construction (the repository interface has no write method). Rows are written IN THE SAME TRANSACTION as the change: the service PUT for a base change (`branch_id NULL`), the override upsert for a branch change. A re-submitted identical price writes NO row — compare with `compareMoney`, never `!==` on a Decimal string.
- **Order pricing is resolved server-side**: effective price = override ?? base, then the single best active promo for that line (biggest discount wins, one promo per line), and the item snapshot stores the POST-promo `unitPrice`/`subtotal` while the order `discount` accumulates the promo discounts. Pure, testable helper: `src/domain/orders/priceResolver.ts`. Promos are never retroactive — a stored nota keeps its snapshot.
- `order_items_subtotal_check` was RELAXED to a floor (`0 <= subtotal <= ROUND(qty * unit_price, 2)`) because the persisted subtotal is now the post-promo amount. The old equality CHECK rejected every discounted line.
- Grants: `promos` R for ADMIN_CABANG, R for PUSAT_AUDITOR (writes are superadmin); `branchPrices` RU for ADMIN_CABANG, R for auditor, NOTHING for KASIR; `priceHistories` R for ADMIN_CABANG + auditor.

## Loyalty free transactions (Wave 7)
- Migration `20261201120000_loyalty_free` (unmanaged): `loyalty_settings` (GLOBAL singleton `id = 1`, seeded by the apply script; deliberately not per-branch — the punch-card is a shop-wide policy) and `orders.is_free` (`isFree` in the API view).
- Both counters are DERIVED, never stored: qualified = the customer's notas that are `PICKED_UP` + `bb = 0` (LUNAS) + NOT free; consumed = free notas whose `status <> CANCELLED`. Slot formula (ONE home: `freeSlotsOf` in `src/domain/loyalty/usecase.ts`): `max(0, floor(qualifiedCount / freeEvery) - consumedSlots)`. An approved void flips the order to CANCELLED, so the slot RETURNS NATURALLY — no extra state, no "returned" flag.
- The slot balance on order create is computed INSIDE the write transaction, with the `customers` row locked `FOR UPDATE` (same rule as the stock availability read): a count checked outside the write it protects is not a check, and two kasir devices must not redeem the same last slot.
- RBAC split: the kasir READS the counter (`loyalty` canRead — `GET /api/loyalty-settings`, `GET /api/customers/:id/loyalty`) but never SPENDS it: `assertCanUseFree` in `orderHandler` demands superadmin or `loyalty` canUpdate on `POST /api/orders { useFree: true }`. `PUT /api/loyalty-settings` carries `superAdminOnly` ON TOP of `loyalty` canUpdate (same rule as the promo write side: a branch must not hand itself a faster free nota through an RBAC grant).
- A free nota is FULL-NOTA only: no partial free line. `useFree` requires `customerId` (400 without) and FORBIDS `payments` (400 with) — every line is priced 0.00, `total = paid = bb = 0`, `isFree: true`. Stock and coins still move: the items physically leave exactly like a paid sale.
- Free nota status rationale: it is written `statusProduksi = PICKED_UP` with `pickedUpAt` stamped — settled and handed over the moment it is written (total 0 → LUNAS by construction, bb = 0), and it never appears as work waiting in the production queue. This is intentional and approved.
- `GET /api/customers/:id/loyalty` is mounted in the customers router BEFORE `/:id` (Express would read `loyalty` as an id, same rule as `/api/orders/:id/receipt`); it is branch-scoped with the 404-not-403 tenant rule. Grants: `loyalty` R for KASIR (ADMIN_CABANG/PUSAT_AUDITOR derive).


## Member vs customer (Wave 11)
- Migration `20261203100000_customer_is_member` (unmanaged): `customers.is_member TINYINT(1) NOT NULL DEFAULT 0`, backfilled to 1 for ALL pre-existing rows (under the old semantics every registered customer accrued loyalty — the backfill preserves their slots).
- A MEMBER (`is_member = 1`) is the recorded loyalty participant; a plain customer exists only to autofill name/phone at the till. Free-slot accrual is GATED on membership: `loyaltyCounters`' qualified-count predicate requires `customer: { isMember: true }`; `freeUsedCount` is untouched.
- `POST /api/orders { becomeMember: true }` (the kasir "mau jadi member" checkbox): with a walk-in, the repository auto-creates the member row INSIDE the order transaction (next per-branch `CUST-NNN` with a P2002 retry, name/phone from the nota, `is_member = 1`) and links it as the nota's `customerId`; with an existing `customerId` it flips that row to member in the same transaction. `becomeMember` + `useFree` on a fresh walk-in 400s (no qualified orders yet) — correct by construction.
- `GET /api/customers?isMember=true|false` — the Android "pelanggan > member" filter. The boolean query param is translated in the repository BEFORE `buildWhereFilter` (delete from `params.filters`, then set the key — the Wave-6 raw-filter lesson).
- `GET /api/customers?search=<term>` is ONE combined search box (code OR name OR phone, contains, case-insensitive via utf8mb4_unicode_ci) — phone tail digits find the row. The "Nama(787)" display is CLIENT-side formatting; the API always returns `name` and `phone` separate.
- `POST/PUT /api/customers` accept an optional `isMember` boolean.

## Provisioning + user management (Phase 2A)
- **Provisioning is central-office only.** Every branch write carries `superAdminOnly` ON TOP of `checkPermission('branches', …)`, so a `canCreate` grant handed out through the RBAC screen still cannot mint tenants. Same rule for branch status changes.
- **A branch admin can never grant a super role.** `CreateUserUsecase` refuses (403) any role whose `is_super` is true for a BRANCH-scoped caller — otherwise the user form becomes a one-click escalation to the central office. A BRANCH-scoped caller also cannot create a `branchId: null` (central-office) account, nor touch a user in another branch.
- **Transaction/rollback contract.** `POST /api/branches` inserts the branch, hashes the admin password and inserts the admin in a single `prisma.$transaction` owned by `branchRepository.createWithAdmin` (a usecase never imports PrismaClient). A duplicate branch code, a duplicate admin email or a missing `ADMIN_CABANG` role aborts it, so there is never a half-created branch. The missing role is a 500 that tells the operator to run `npm run db:seed`.
- **Temporary passwords.** If the client omits `password`, the server generates one (crypto, base64url, ≥12 chars) and returns it ONCE as `data.temporaryPassword`. It is never logged, never stored in plaintext, and no other endpoint returns it.
- **Password reset / deactivation** bump `users.token_version` in the same operation, so every existing session of that user dies immediately. Self-deactivation is a 400.
- `isCentral` is not settable through the API: the central-office row is a seeded singleton.

## Boundaries
- NEVER commit `.env` or `backups/` (both gitignored).
- NEVER run destructive DB ops without a dump in `backups/` first.
- NEVER trust a client-supplied `branchId`.

## Dependencies
- Runtime: express 5, @prisma/client 7 + @prisma/adapter-mariadb 7, zod 4, jsonwebtoken, bcrypt, helmet, cors, morgan, express-rate-limit, cookie-parser, dotenv.
- Dev: typescript, tsx, vitest, prisma CLI, @types/*.

## Config
- `.env` (never committed): `DATABASE_URL`, `PORT`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `JWT_EXPIRES_IN`, `JWT_REFRESH_EXPIRES_IN`. Defaults: `PORT=3100`, `DATABASE_URL=mysql://root:<password>@localhost:3306/laundry_db`, `JWT_EXPIRES_IN=1h`, `JWT_REFRESH_EXPIRES_IN=7d`.
- `.env.example` documents the variable names with `<YOUR_...>` placeholders only — never real secret values.

## Error Handling
- `AppError` (`src/config/errors.ts`) + NotFoundError 404, ValidationError 400, ConflictError 409, UnauthorizedError 401, ForbiddenError 403.
- The central handler (`src/middleware/errorHandler.ts`) maps AppError, ZodError and Prisma known errors (P2002 → 409, P2025 → 404, P2003 → 400) to the error envelope; anything unknown becomes a generic 500 and a stack is never leaked.

## Troubleshooting
- `TS2339 Property X does not exist on PrismaClient` after a schema change → run `npx prisma generate`.
- `Do not know how to serialize a BigInt` → the `BigInt.prototype.toJSON` patch in `src/server.ts`.
- Prisma pool timeout / RSA public key error → `allowPublicKeyRetrieval: true` in `src/config/database.ts`.
- `403 You do not have canRead access on menu "x"` for a user that should have it → the grant lives in `role_menu_grants` on the ROLE, not the user; run `npm run rbac:seed`, then `npm run rbac:verify`.
- `403 This action is restricted to central administrators` → the route carries `superAdminOnly`: branch provisioning and branch updates are central-office only, no matter which grants the role holds.
- `403 Permission key is unknown: x` → add the key to `MENU_KEYS` in `src/domain/permissions/menus.ts`; the guard refuses an unregistered key on purpose.
- A branch user sees another branch's rows → that is a BUG, never a config: run `npm test` (the scoping cases are in `src/__tests__/phase1.test.ts`).
- A test file fails once and passes on re-run with no code change → two `vitest` processes were hitting the same `laundry_db` at once (a previous run still in flight, or a second terminal). The suites share the real database, so fixtures collide. Never run `npm test` twice concurrently; wait for the first run to exit.
- `Invalid branchId ... must be a positive integer` / `Unknown branchId ...` → `X-Branch-Id` is only honoured for a `scope_type = ALL` user, and it must name a real branch.
- `This session is no longer valid` → `logout` (or a password reset) bumped `token_version`; sign in again.
- `ERROR 1215 Cannot add foreign key constraint` while creating a table with a STORED generated column → that column's base column cannot use `ON UPDATE CASCADE`. Use `ON UPDATE RESTRICT`. (Historical: `shift_sessions` was retired in Wave 2, but the rule still applies to any generated column.)
- `GET /api/services/prices/resolved` returning a 400 about a service id → the branch-price router was mounted AFTER `/api/services`. It must stay BEFORE it.
- `ERROR 3823 Check constraint 'x' cannot refer to column 'y' which is used in a foreign key constraint with ON UPDATE CASCADE` → MySQL refuses to combine a `CHECK` and a cascading update on the same column. `order_items.service_id` uses `ON UPDATE RESTRICT` for that reason: ids are autoincrement and never updated, so nothing is lost.
- `409 No shift covers the current time` on `POST /api/orders` → the branch has no `shift_template` whose window contains the Jakarta clock right now. Add or widen a template; a nota without a shift is cash nobody reconciles.
- `400 The remaining balance of IST-… is X` → `amount` is the money APPLIED, not the money handed over. Send the cash the customer gave as `tenderedAmount` and the change is computed.
- `400 … is sold per piece, so qty must be a whole number` → the service has `unitType = ITEM`/`COIN`/`SASET`. Only `KG` takes fractional weight.
- `409 An order that is X can only move to …` → the lifecycle chain is enforced; there is no way to skip `DONE` before `PICKED_UP`.
- `GET /api/promos?status=INACTIVE` → 400 `Unknown argument 'status'` → the filter reached Prisma's `where` instead of being translated into `isActive`. Consume it BEFORE `buildWhereFilter`.
- A price history row appears for a price that never moved → the no-op check used `!==` on a Decimal string (`'8000'` vs `8000`). Compare with `compareMoney`.
- `500 Check constraint 'order_items_subtotal_check' is violated` on a discounted nota → the DB still carries the old equality CHECK. Wave 6 replaces it with `order_items_subtotal_floor`; apply the migration's section D (or the ALTER by hand if the migration was already recorded).
- `403 Redeeming a loyalty free nota is not allowed for your role` (kasir on `useFree`) → BY DESIGN: redeeming a slot needs superadmin or `loyalty` canUpdate. The kasir reads the counter but never spends it; hand the nota to the branch admin.
- `400 No free slot available for this customer` → the derived balance is zero: `floor(qualified / freeEvery) <= consumed`. Check `GET /api/customers/:id/loyalty` (qualified needs `PICKED_UP` AND `bb = 0` AND not free; a cancelled free nota returns its slot).
- `409 Order … is PICKED_UP. A void can only be requested while the nota is RECEIVED or PROCESSING` on a free nota → the free nota is born terminal (`PICKED_UP` + LUNAS by construction), so the void-request flow never accepts it; a wrongly-redeemed slot is corrected at the data level (flip the order to CANCELLED) — the counter follows automatically.
