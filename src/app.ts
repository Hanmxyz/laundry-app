import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import morgan from 'morgan';
import cookieParser from 'cookie-parser';
import { errorHandler, notFoundHandler } from './middleware/errorHandler';
import { successResponse } from './utils/response';
import authRouter from './presentasion/routers/auth/authRouter';
import branchRouter from './presentasion/routers/branches/branchRouter';
import userRouter from './presentasion/routers/users/userRouter';
import roleRouter from './presentasion/routers/roles/roleRouter';
import unitsRouter from './presentasion/routers/units/unitsRouter';
import categoriesRouter from './presentasion/routers/categories/categoriesRouter';
import servicesRouter from './presentasion/routers/services/servicesRouter';
// Wave 6 — mounted BEFORE /api/services: the prices sub-family must be wired
// before the catalogue router, or Express would offer "/api/services/prices"
// to servicesRouter first and its `/:id` family would treat "prices" as an id.
import branchPriceRouter from './presentasion/routers/branchPrices/branchPriceRouter';
import promoRouter from './presentasion/routers/promos/promoRouter';
import priceHistoryRouter from './presentasion/routers/priceHistories/priceHistoryRouter';
import customersRouter from './presentasion/routers/customers/customersRouter';
import employeesRouter from './presentasion/routers/employees/employeesRouter';
import branchStockRouter from './presentasion/routers/branchStock/branchStockRouter';
import shiftTemplatesRouter from './presentasion/routers/shiftTemplates/shiftTemplatesRouter';
import orderRouter from './presentasion/routers/orders/orderRouter';
import receivableRouter from './presentasion/routers/receivables/receivableRouter';
import voidRequestRouter from './presentasion/routers/voidRequests/voidRequestRouter';
import expenseRouter from './presentasion/routers/expenses/expenseRouter';
import reportRouter from './presentasion/routers/reports/reportRouter';
import shiftClosureRouter from './presentasion/routers/shiftClosures/shiftClosureRouter';
import coinMovementRouter from './presentasion/routers/coinMovements/coinMovementRouter';
// Wave 7 — loyalty free transactions (nota gratis member). The settings family
// is GLOBAL (no branch_id), and the per-customer counter lives under
// /api/customers/:id/loyalty in the customers router.
import loyaltyRouter from './presentasion/routers/loyalty/loyaltyRouter';
// Wave 13 — LOAD promo (promo load gratis). Also a GLOBAL settings family (no
// branch_id): the per-customer status lives under
// /api/customers/:id/load-promo in the customers router.
import loadPromoRouter from './presentasion/routers/loadPromo/loadPromoRouter';

const app = express();

app.use(helmet());
app.use(
  cors({
    origin: true,
    credentials: true,
  })
);
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true }));
app.use(cookieParser());

// Request logging is for a human watching a dev server. It is suppressed under
// vitest so the test run reports assertions, not a wall of HTTP access lines.
const isTestRun = process.env.NODE_ENV === 'test' || process.env.VITEST === 'true';
if (process.env.NODE_ENV !== 'production' && !isTestRun) {
  app.use(morgan('dev'));
}

// Health check
app.get('/api/health', (_req, res) => {
  return successResponse(
    res,
    { status: 'ok', service: 'laundry-api', time: new Date().toISOString() },
    'Service is healthy'
  );
});

// ── Phase 1 — tenancy + auth ────────────────────────────────────────────────
app.use('/api/auth', authRouter);
// Tenancy. Reads are branch-scoped; writes are central-office only
// (`superAdminOnly`) — provisioning a branch also creates its ADMIN_CABANG.
app.use('/api/branches', branchRouter);
app.use('/api/users', userRouter);
// Read-only role picker for the user form.
app.use('/api/roles', roleRouter);

// ── Phase 3A — global catalogue master data ─────────────────────────────────
// The catalogue families are GLOBAL tables (no branch_id): reads are open to any role
// holding the grant, writes carry `superAdminOnly` because the central office
// owns prices and the catalogue. No `resolveScope` is mounted on these routes.
// Wave 5 retired /api/products: accessories are category-ITEM services.
app.use('/api/units', unitsRouter);
app.use('/api/categories', categoriesRouter);
// Wave 6 — the branch price override sub-family. Mounted BEFORE /api/services
// (see the import note): /api/services/prices must resolve here, not inside the
// catalogue router's `/:id` family.
app.use('/api/services/prices', branchPriceRouter);
app.use('/api/services', servicesRouter);

// Promos (Android: Promo) — a CENTRAL marketing rule. Global table (no
// branch_id): reads are open to grant holders; writes carry `superAdminOnly`
// inside the router, exactly like the catalogue families.
app.use('/api/promos', promoRouter);

// Price history (Android: RiwayatHarga) — READ-ONLY, session-scoped. Rows are
// written by the price paths themselves; there is no write route.
app.use('/api/price-histories', priceHistoryRouter);
app.use('/api/loyalty-settings', loyaltyRouter);
app.use('/api/load-promo-settings', loadPromoRouter);

// ── Phase 3B — tenant-scoped master data ────────────────────────────────────
// Customers and employees BELONG to a branch (non-nullable branch_id), so these
// routes deliberately carry NO `superAdminOnly`: a branch administrator must be
// able to manage its own shop's customers and staff. The central office reaches
// the same routes by selecting a branch with `X-Branch-Id`. Every route mounts
// `resolveScope`, which resolves the tenant selector from the SESSION — a
// `branchId` in the query string or body is never accepted.
app.use('/api/customers', customersRouter);
app.use('/api/employees', employeesRouter);

// Per-branch stock is MANUAL and branch-owned (Phase 4). No `superAdminOnly`:
// a branch counts its own shelf; the central office corrects the same numbers by
// selecting a branch with `X-Branch-Id`.
app.use('/api/branch-stocks', branchStockRouter);

// Shift templates belong to a branch (Wave 2). No `superAdminOnly`: a branch
// administrator manages its own shift windows; the central office reads the same
// rows with `X-Branch-Id`. Orders resolve the applicable template server-side.
app.use('/api/shift-templates', shiftTemplatesRouter);

// Orders and the money received against them (Phase 6). No `superAdminOnly`: a
// nota belongs to the branch that wrote it, and the central office reads the same
// rows with `X-Branch-Id`. Receivables is a view over orders, mounted separately
// because it has its own menu key.
app.use('/api/orders', orderRouter);
app.use('/api/receivables', receivableRouter);

// Void requests and expenses (Wave 3, Android PermintaanVoid / Pengeluaran).
// Same tenancy rule as orders: branch-owned rows, no `superAdminOnly`; the
// central office reads them with `X-Branch-Id`.
app.use('/api/void-requests', voidRequestRouter);
app.use('/api/expenses', expenseRouter);

// Shift recap (Android RekapShift) + shift closures (TutupKasir) — Wave 4.
// Same tenancy rule: branch-owned rows, no `superAdminOnly`; the central
// office reads them with `X-Branch-Id`. Closures are immutable (no PUT/DELETE).
app.use('/api/reports', reportRouter);
app.use('/api/shift-closures', shiftClosureRouter);

// Coin movements (Android MutasiKoin) — Wave 5. Same tenancy rule as orders:
// branch-owned, append-only; the central office reads with `X-Branch-Id`.
app.use('/api/coin-movements', coinMovementRouter);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
