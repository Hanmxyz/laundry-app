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
- Seed: `npm run db:seed`
- **FORBIDDEN:** `prisma migrate dev`, `prisma db push`, `prisma migrate reset`. The `laundry_db` database is UNMANAGED — DDL is hand-written SQL in `prisma/migrations/<timestamp>_<name>/migration.sql`, applied by a guarded script and recorded with `npx prisma migrate resolve --applied <name>`.

## Conventions
- Layers: `src/domain/<module>/` (usecase + zod validation + repository INTERFACE), `src/data/db/<module>Repository.ts` (Prisma implementation), `src/presentasion/http|routers/` (handlers + routers wiring usecase + repo). A usecase must NEVER import PrismaClient.
- `presentasion` keeps the intentional historical typo — do not rename it.
- Validate every payload with zod via `src/middleware/validate.ts`.
- Response envelope: `{ success, message, data, meta? }` through `successResponse(res, data, msg)` (`src/utils/response.ts`); errors: `{ success: false, error: { code, message } }` with `meta { page, limit, total, totalPages }` on lists.
- Money is `DECIMAL`: `String()`/`Number()` a Decimal before serializing; `BigInt.prototype.toJSON` is patched in `src/server.ts`.
- `branchId` is never trusted from the client — scope comes from the authenticated session.
- All file content is English: code, comments, docs, filenames, commit messages.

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
