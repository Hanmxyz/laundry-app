import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import { decideVoidRequestSchema } from '../../../domain/voidRequests/validation';
import { decideVoidRequest, getVoidRequest, listVoidRequests } from '../../http/voidRequestHandler';

const router = Router();

/**
 * Void requests are TENANT-SCOPED: a request belongs to the branch of the nota
 * it targets, so there is NO `superAdminOnly`. The central office reads the
 * same rows by selecting a branch with `X-Branch-Id`.
 *
 * Creating the request happens on the orders router
 * (POST /api/orders/:id/void-requests); this router carries the decision list
 * and the decide action.
 */

/** GET /api/void-requests — scoped list, `?status=PENDING|APPROVED|REJECTED`. */
router.get('/', ...checkPermission('voidRequests', 'canRead'), ...resolveScope, listVoidRequests);

/** GET /api/void-requests/:id — outside the caller's scope this is a 404, not a 403. */
router.get('/:id', ...checkPermission('voidRequests', 'canRead'), ...resolveScope, getVoidRequest);

/** POST /api/void-requests/:id/decide — approve or reject. Guarded by canUpdate,
 *  and the usecase refuses to let the requester decide their own request. */
router.post(
  '/:id/decide',
  ...checkPermission('voidRequests', 'canUpdate'),
  ...resolveScope,
  validateBody(decideVoidRequestSchema),
  decideVoidRequest
);

export default router;
