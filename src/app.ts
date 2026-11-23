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

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
