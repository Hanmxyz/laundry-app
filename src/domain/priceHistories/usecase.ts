/**
 * Price history usecases (Android: RiwayatHarga).
 *
 * READ-ONLY. There is no create, no update, no delete — history is written by
 * the price paths themselves, and the only usecase here is the scoped,
 * paginated list.
 */
import { PaginationParams } from '../../utils/pagination';
import { PriceHistoryListResult } from './entity';
import { PriceHistoryRepository } from './repository';

export class ListPriceHistoriesUsecase {
  constructor(private readonly repository: PriceHistoryRepository) {}

  execute(params: PaginationParams, scope: Record<string, unknown>): Promise<PriceHistoryListResult> {
    return this.repository.list(params, scope);
  }
}
