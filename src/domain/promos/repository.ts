/**
 * Persistence contract for promos (Android: Promo).
 *
 * INTERFACE ONLY — the Prisma implementation lives in
 * `src/data/db/promoRepository.ts`, so a usecase never sees Prisma.
 */
import { PaginationParams } from '../../utils/pagination';
import {
  CreatePromoInput,
  PromoListResult,
  PromoRecord,
  PromoStatus,
  UpdatePromoInput,
} from './entity';

export interface PromoRepository {
  /** Paginated list. Default hides INACTIVE rows unless `?status=INACTIVE`. */
  findMany(params: PaginationParams): Promise<PromoListResult>;

  findById(id: number): Promise<PromoRecord | null>;

  create(input: CreatePromoInput): Promise<PromoRecord>;

  update(id: number, input: UpdatePromoInput): Promise<PromoRecord>;

  /** Flip ACTIVE <-> INACTIVE (the `is_active` boolean). No physical delete. */
  setStatus(id: number, status: PromoStatus): Promise<PromoRecord>;

  /** Duplicate-name probe; `exceptId` excludes the row being edited. */
  existsByName(name: string, exceptId?: number): Promise<boolean>;
}
