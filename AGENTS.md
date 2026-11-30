# laundry-api (BE)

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
- `POST /api/users`, `PUT /api/users/:id/password`, `PATCH /api/users/:id/status` — `resolveScope` + own-branch rule.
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
- `employees` is deliberately NOT `users`: an employee is a person on the payroll who may never log in (Kasir Rina exists with no account), while a `User` is a login credential. Only the branch admin has a login.
- Retirement is `PATCH /:id/status` (ACTIVE/INACTIVE); no `DELETE` route exists in either family. Default lists hide INACTIVE rows unless `?status=INACTIVE`.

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

## Shifts + opname (Phase 5)
- `GET /api/shifts`, `GET /api/shifts/current`, `GET /api/shifts/:id`, `POST /api/shifts/open`, `PUT /api/shifts/:id/opname/:productId`, `POST /api/shifts/:id/close`. Migration `20261127140000_shift_opname` (`scripts/migrations/apply-20261127140000-shift-opname.sh`).
- The paper sheet's three accessory columns are now DERIVED, never typed: `Stok` = `stock_opname_lines.opening_qty` (snapshot of `branch_stocks.quantity` taken at OPEN), `Sisa` = the live shelf at CLOSE, `Jual` = `opening_qty - Sisa`, `selisih` = `closing_qty - Sisa`. A client may only ever send `closingQty`.
- **One OPEN shift per branch, enforced in the DATABASE.** MySQL has no partial unique index, so the migration adds a STORED generated column `open_branch_id = CASE WHEN status='OPEN' THEN branch_id ELSE NULL END` plus `UNIQUE (open_branch_id)`. NULLs do not collide, so any number of CLOSED shifts coexist while a second OPEN one is impossible. Prisma does not model the column — that is the point: application code cannot write it.
- **`shift_sessions.branch_id` uses `ON UPDATE RESTRICT`, not CASCADE** — MySQL rejects a foreign key with `ON UPDATE CASCADE` on a column feeding a STORED generated column (error 1215). Not a style choice; the alternative does not compile.
- `openingQty` is read INSIDE the open transaction. A sale landing at the same moment is either included in the snapshot or waits — it can never slip between the read and the write.
- `/api/shifts/current` returns `data: null` with **200** when nothing is open. A branch before its first shift is a valid state, not an error, so a 404 would push the client into the wrong path. It is also declared **BEFORE** `/:id` in the router, or Express matches "current" as an id.
- `businessDate` is the date in **Asia/Jakarta**, computed with `Intl.DateTimeFormat`, not the process date. A server in UTC would otherwise file every evening shift after 17:00 WIB under the next day and quietly corrupt the daily report.
- Closing is one transaction: derive every line, push each disagreement into `branch_stocks` as an `ADJUSTMENT` movement, then seal `cashExpected` / `cashVariance`. A negative `difference` (stock found MORE than expected) is kept visible, never clamped.
- Lines the operator never counted are finalised at the live shelf with a zero difference and reported as `assumedUnchanged` in the response — "I forgot to count" must look different from "I counted and it matched".
- A CLOSED shift is history: closing again is 409, and an opname write on it is 404.
- `cashExpected` = `openingCash` + every CASH payment written against that shift (Phase 6). QRIS is excluded by the method filter, not subtracted later — a transfer never enters the drawer. Integer cents, so the variance prints as `0`, not `-0.0000001`.
- Grants: `shifts` is RCU for both KASIR and ADMIN_CABANG — the cashier is the person who opens and closes the till. `PUSAT_AUDITOR` reads.

## Orders + payments (Phase 6)
- `GET /api/orders`, `GET /api/orders/:id`, `GET /api/orders/:id/receipt`, `POST /api/orders`, `POST /api/orders/:id/payments`, `PATCH /api/orders/:id/status`, `GET /api/receivables`. Migration `20261128090000_orders_payments` (`scripts/migrations/apply-20261128090000-orders-payments.sh`).
- **A nota cannot exist outside an open shift.** `orders.shift_id` is `NOT NULL` and the server reads the branch's OPEN shift inside the transaction; with no shift open the write is 409. That is the paper sheet's structure, and it is what makes `cashExpected` add up at close.
- `code` is `LDR-YYMMDD-NNNN`, numbered **per branch per business date** (`@@unique([branchId, businessDate, dailySeq])`, plus `@@unique([branchId, code])`). Two branches both print `-0001`; the central office never sees them side by side because it always reads one branch through `X-Branch-Id`. A collision from two devices is retried on the unique index, not silently duplicated.
- **Every total is derived, never accepted.** `subtotal`, `total`, `paidAmount` and `bbAmount` are refused in the payload (strict schema) and computed server-side; the database re-checks them with `CHECK (total = subtotal - discount)` and `CHECK (bb_amount = total - paid_amount)`.
- The line price is read from the CATALOGUE. A client may send `unitPrice`, but only the catalogue value is accepted — a stale price on the device is a 400, never a silent discount. `OrderItem.name` snapshots the catalogue name at order time so a later rename cannot rewrite history.
- Every line references a SERVICE (`order_items.service_id` NOT NULL; Wave 5 removed the product_id alternative). A line whose service has `tracksStock` deducts `branch_stocks` and files a `SALE` movement **in the same transaction as the nota**, so a nota can never exist without its stock leaving the shelf, and the shelf can never leave without a nota. A line whose service has `coin_out > 0` also feeds ONE auto-`JUAL` coin movement per nota (sum of `coin_out × qty`, signed negative, `order_id` linked).
- Quantity shape follows the unit: `KG` accepts decimals (3 dp), `ITEM`/`COIN` must be whole numbers. Money arithmetic is integer cents (`src/domain/shared/money.ts`) — `2.5 kg x 7,000` is exactly `17500`, not `17500.000000000002`.
- **BB is not a payment method.** `bbAmount` is derived as `total - paidAmount`; an unpaid remainder is settled by a later Payment row. Applying money above the remaining balance is 400, and the extra cash is expressed as `tenderedAmount` (change), so the ledger never records money nobody handed over. Omitting `tenderedAmount` on CASH means "exactly enough" — the column still records it, so the drawer arithmetic has no nulls.
- QRIS takes no `tenderedAmount` and produces no change — enforced by a `CHECK`, not only by the schema.
- Lifecycle: `RECEIVED -> PROCESSING -> DONE -> PICKED_UP`, with `RECEIVED -> DONE` allowed for express work. `PICKED_UP` and `CANCELLED` are terminal. `DONE` stamps `finishedAt`, `PICKED_UP` stamps `pickedUpAt`.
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
- `Invalid branchId ... must be a positive integer` / `Unknown branchId ...` → `X-Branch-Id` is only honoured for a `scope_type = ALL` user, and it must name a real branch.
- `This session is no longer valid` → `logout` (or a password reset) bumped `token_version`; sign in again.
- `ERROR 1215 Cannot add foreign key constraint` while creating a table with a STORED generated column → that column's base column cannot use `ON UPDATE CASCADE`. Use `ON UPDATE RESTRICT` (`shift_sessions.branch_id` does).
- `Duplicate entry ... for key 'uq_shift_sessions_one_open_per_branch'` → the branch already has an OPEN shift. Close it first; two open shifts would be two counts of one drawer.
- `GET /api/shifts/current` returning a 400 about an id → the route was moved below `/:id` in the router. `/current` must stay above it.
- Shift filed under the wrong day → `businessDate` comes from `jakartaBusinessDate()`; the process `TZ` is irrelevant by design, so check the server clock, not the timezone setting.
- `ERROR 3823 Check constraint 'x' cannot refer to column 'y' which is used in a foreign key constraint with ON UPDATE CASCADE` → MySQL refuses to combine a `CHECK` and a cascading update on the same column. `order_items.service_id` / `product_id` use `ON UPDATE RESTRICT` for that reason: ids are autoincrement and never updated, so nothing is lost.
- `409 No shift is open in this branch` on `POST /api/orders` → the till is closed. Open a shift first; a nota without a shift is cash nobody reconciles.
- `400 The remaining balance of LDR-… is X` → `amount` is the money APPLIED, not the money handed over. Send the cash the customer gave as `tenderedAmount` and the change is computed.
- `400 … is sold per piece, so qty must be a whole number` → the service has `unitType = ITEM`/`COIN`. Only `KG` takes fractional weight.
- `409 An order that is X can only move to …` → the lifecycle chain is enforced; there is no way to skip `DONE` before `PICKED_UP`.
