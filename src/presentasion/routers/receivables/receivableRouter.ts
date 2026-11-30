import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { listReceivables } from '../../http/orderHandler';

const router = Router();

/**
 * Receivables is a VIEW over orders, not a table: every row is an order whose
 * `bb_amount` is still above zero. It has its own menu key so the owner can see
 * who owes what without also being granted the ability to write notas.
 */

/** GET /api/receivables — notas with an unpaid remainder, oldest first. */
router.get('/', ...checkPermission('receivables', 'canRead'), ...resolveScope, listReceivables);

export default router;
