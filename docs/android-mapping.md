# Fase 0 — Android App ↔ Backend Mapping

Source app: `C:\Users\mfarh\Downloads\app-debug.apk` (decompiled, `com.projek.laundry_istiqomah`, fully offline/Room — no HTTP layer yet).
Target backend: this repo. All app concepts map onto the existing multi-branch model.

## Locked decisions

| # | Decision | Consequence |
|---|----------|-------------|
| 1 | Shift = per-branch TIME TEMPLATE (`nama`, `jamMulai`, `jamSelesai`), never opened/closed | `orders.shift_id` resolved server-side from transaction time; `shift_sessions` + `stock_opname_lines` dropped; close-out is a snapshot table `shift_closures` (per branch+date+shift) storing rekap + `uangFisik` |
| 2 | Soap/softener = `services` rows with a new group ITEM that tracks stock | `products`/`branch_stocks`/`stock_movements` repurposed to reference sellable ITEM services (or replaced by `service_stocks`); no separate product catalogue |
| 3 | "Pay later" is allowed for every cashier — it is a timing choice, not a risk gate | No permission/setting; order may be created UNPAID and settled by a later payment |

## Concept mapping (app → backend)

| App (Room/Kotlin) | Backend | Notes |
|---|---|---|
| `Pengguna` (pengguna/sandi, Peran OWNER/STAFF, idCabang, idShift) | `users` + `roles` | App login is local → replaced by `POST /api/auth/login`. App role OWNER ≈ branch admin (ADMIN_CABANG) or central; STAFF ≈ cashier. `idShift` on pengguna unused in flow (shift derives from time) — ignore. |
| `Cabang` (kode IST-01, nama, alamat, jamBukaMulai/Tutup, aktif) | `branches` | Add `open_time`/`close_time` columns (display only). |
| `Shift` (nama, jamMulai, jamSelesai, per cabang) | NEW `shift_templates` | Replaces current `shifts` module semantics. Midnight-crossing allowed (jamSelesai < jamMulai). |
| `Layanan` (nama, grup SELF_SERVICE/FULL_SERVICE/EXPRESS/ITEM, satuan KG/PCS/KOIN/SASET, durasiMenit, koinKeluar, urutan, aktif) | `services` | Add columns: `tracks_stock` (bool), `coin_out` (int), `duration_min` (int), `sort_order` (int). `UnitType` gains `SASET`; `ServiceCategory` gains `ITEM`. |
| `HargaOutlet` (kodeOutlet + idLayanan → harga) | NEW `branch_service_prices` | Optional override; falls back to `services.price`. |
| `PerubahanHarga` (namaLayanan, hargaLama→hargaBaru, berlakuMulai, diubahOleh) | NEW `price_histories` | Written on every service/override price change. |
| `Nota` (nomor IST-YYYYMMDD-NNN, waktu, pelanggan, telepon, outlet, kasir, shift, metode, statusBayar, statusProduksi, diskon, dibayar, catatan) | `orders` + `payments` | Order code format changed to `IST-YYYYMMDD-NNN` per branch per day. statusProduksi maps to existing `OrderStatus` (DITERIMA→RECEIVED, DIPROSES→PROCESSING, SIAP_DIAMBIL→DONE, DIAMBIL→PICKED_UP). A nota whose lines contain no FULL_SERVICE/EXPRESS work (pure self-service; ITEM lines are accessories) is born SIAP_DIAMBIL (DONE) with `finishedAt` stamped — the shop skips the production queue; mixed notas follow DITERIMA→DIPROSES→SIAP_DIAMBIL→DIAMBIL as before. statusBayar derived from paid/bb + void state. `metode`/`dibayar` live on `payments`. `telepon` is `orders.customer_phone` — a SNAPSHOT (customer's number at order time, or typed in for a walk-in) returned as `customerPhone` so the app can build the WhatsApp link from the nota alone; `alamat` is `orders.customer_address` — the delivery/pickup address snapshot at the time the nota was created, or the one the cashier typed in for a walk-in, returned as `customerAddress`. `kasir` is `orders.created_by_id` → `cashierName` (and `payments[].receivedByName` for whoever took each payment); tendered/change live per payment (`payments.tendered_amount` / `change_amount`) and are also returned as order-level CASH-only aggregates `order.tenderedAmount` / `order.changeAmount` (null when no CASH payment; `paidAmount` is the applied amount, not the cash received). |
| `BarisNota` (nama, jumlah STRING, hargaSatuan, subtotal, urutan, catatan) | `order_items` | App sends qty as string ("2,5 kg"); backend parses to Decimal. Add `sort_order`. Prices are whole-rupiah longs in app; backend DECIMAL(14,2) with .00. |
| Bayar: CASH (tendered ≥ total, change), QRIS, "Nanti" (unpaid) | `payments` + `orders.paid_amount`/`bb_amount` | No partial pay from the app UI; backend supports it anyway. Pelunasan = `POST /api/orders/:id/payments`. |
| `PermintaanVoid` (nomorNota, alasan, kasir → owner approve/reject) | NEW `void_requests` | StatusBayar MENUNGGU_VOID / VOID_DISETUJUI. Approved void cancels the order and reverses its payments from rekap. |
| `Pengeluaran` (kategori, jumlah, keterangan, outlet, dicatatOleh, waktu) | NEW `expenses` (+ `expense_categories` lookup) | Tenant-scoped per branch. |
| Tutup kasir: `RekapShift` (tunai, qris, piutang, jumlahNota) + `uangFisik` → `TutupKasir` | NEW `shift_closures` | `GET /api/reports/shift-recap?date=&shiftId=` computes live; `POST /api/shift-closures` stores snapshot (rekap JSON + uangFisik + selisih + closedBy). |
| `StokItem` (kodeOutlet + idLayanan, jumlah, batasMinimum, StatusStok HABIS/MENIPIS/AMAN) | `branch_stocks` (re-pointed to services) | Status derived: 0 → HABIS, ≤ minStock → MENIPIS, else AMAN. Sale of a tracks_stock item decrements via stock ledger. |
| `MutasiKoin` (tipe JUAL/PANEN_COIN_BOX/KOMPENSASI_MESIN_RUSAK/BELI_SUPPLIER/KOREKSI_AUDIT, jumlah, petugas) | NEW `coin_movements` | `JUAL` written automatically from `services.coin_out × qty` when a nota is saved. |
| `Promo` (tipe PERSENTASE/JUMLAH, nilai, sasaran LAYANAN/KATEGORI + namaSasaran, hari[], jam, tanggal, aktif) | NEW `promos` | Kasir price resolution: promo (if active now) → branch override → base price. Applied server-side on order create; stored as `discount`/snapshot unit price. |
| `Pelanggan` (nama, telepon) + member check | `customers` | App only needs name+phone; backend keeps code-per-branch. Optional link from order — a walk-in nota has `customer_id` NULL but still carries its own `customer_phone` snapshot. Search "Nama(787)" = client formatting over `GET /customers?search=` (matches name/phone/code; API returns them separate). |
| Member (loyalty participant) | `customers.is_member` | Member = recorded for free-nota loyalty; accrual gated on it. List: `?isMember=true`. Join at the till: `POST /orders` body `becomeMember: true` (walk-in auto-creates `CUST-NNN`, existing customer flips to member). |
| Printer Bluetooth / WA share / CSV export | — | Pure client-side, no backend work. |
| Notifikasi, Dashboard ringkasan, Laporan (periode, unduh CSV) | Report endpoints | `GET /api/reports/dashboard`, `GET /api/reports/sales?from=&to=` etc. CSV built client-side or `?format=csv` later. |

## Endpoint surface (target)

Existing (keep): auth login/refresh/logout/me, branches, users, roles, customers, employees, services, categories, units.

New/changed:
- `GET|POST /api/shift-templates`, `PUT /:id` — per-branch time templates
- `GET|PUT /api/services/:id/price` (+branch scope) or `branch_service_prices` CRUD under `/api/services/prices`
- `POST /api/orders` — server resolves shift from time, applies promo/override price, accepts `payNow: {method, tendered}` or unpaid
- `POST /api/orders/:id/payments` — pelunasan (CASH tendered/change, QRIS reference)
- `PATCH /api/orders/:id/status` — advance production status; `POST /api/orders/:id/handover` (serahkan → PICKED_UP)
- `POST /api/orders/:id/void-requests`, `GET /api/void-requests`, `POST /api/void-requests/:id/decide` (owner)
- `GET|POST /api/expenses`, `PATCH /:id/status`
- `GET /api/reports/shift-recap`, `POST /api/shift-closures`, `GET /api/shift-closures`
- `GET|PUT /api/stocks` (per branch, services with tracks_stock), ledger stays append-only
- `GET|POST /api/coin-movements`
- `GET|POST /api/promos`, `PUT /:id`, `PATCH /:id/status`
- `GET /api/reports/dashboard`, `GET /api/reports/sales`

## Schema changes (new migrations, hand-written SQL as per repo rules)

1. `shift_templates` (branch_id FK, name, start_time, end_time, is_active); DROP/retire `shift_sessions` + `stock_opname_lines` and remove `orders.shift_id` FK to sessions → re-point to `shift_templates` (nullable during transition).
2. `services`: + `tracks_stock`, `coin_out`, `duration_min`, `sort_order`; enums extended (ITEM category, SASET unit).
3. Retire `products`; move any real rows into `services` (ITEM, tracks_stock=true); re-point `branch_stocks.product_id` → `service_id`; same for `stock_movements`.
4. `branch_service_prices` (branch_id, service_id, price, unique pair).
5. `price_histories` (service_id, branch_id NULL = base, old_price, new_price, effective_at, changed_by).
6. `void_requests` (branch_id, order_id, reason, requested_by, decided_by, decision, decided_at).
7. `expenses` (branch_id, category, amount, note, recorded_by, recorded_at) + optional `expense_categories`.
8. `shift_closures` (branch_id, business_date, shift_template_id, cash, qris, receivable, order_count, physical_cash, variance, closed_by, snapshot JSON).
9. `coin_movements` (branch_id, type, quantity, order_id NULL, actor, note, created_at).
10. `promos` (name, type, value, target_type LAYANAN/KATEGORI, target_ref, days JSON, time_start/end, date_start/end, is_active).
11. `branches`: + `open_time`, `close_time`.
12. `orders.code` format `IST-YYYYMMDD-NNN`; order_items + `sort_order`.

All new transactional tables carry `branch_id` NOT NULL + index (tenant audit). Price resolution and shift resolution are server-side; the client never sends prices, shift ids, paid/bb amounts, or stock deltas.

## Open questions for later phases

- Employee vs user: app "pegawai" screen — keep backend employees as HR records, login accounts remain `users`.
- Promo on already-saved nota: never retroactive (snapshot stands).
- Coin balance display per branch: derived from `coin_movements` sum.
