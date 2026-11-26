import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createCustomerSchema,
  customerStatusSchema,
  updateCustomerSchema,
} from '../../../domain/customers/validation';
import {
  createCustomer,
  getCustomer,
  listCustomers,
  setCustomerStatus,
  updateCustomer,
} from '../../http/customerHandler';

const router = Router();

/**
 * Customers are TENANT-SCOPED: they belong to one branch, so there is NO
 * `superAdminOnly` here (unlike the global service catalogue). A branch
 * administrator must be able to manage its own customers; the central office
 * reaches the same routes by selecting a branch with `X-Branch-Id`.
 *
 * `resolveScope` runs on every route: it resolves the tenant selector from the
 * SESSION (never from the query string or body) and rejects a BRANCH-scoped
 * account that has no branch.
 */

/** GET /api/customers — scoped list. INACTIVE rows only with `?status=INACTIVE`. */
router.get('/', ...checkPermission('customers', 'canRead'), ...resolveScope, listCustomers);

/** GET /api/customers/:id — outside the caller's scope this is a 404, not a 403. */
router.get('/:id', ...checkPermission('customers', 'canRead'), ...resolveScope, getCustomer);

router.post(
  '/',
  ...checkPermission('customers', 'canCreate'),
  ...resolveScope,
  validateBody(createCustomerSchema),
  createCustomer
);

router.put(
  '/:id',
  ...checkPermission('customers', 'canUpdate'),
  ...resolveScope,
  validateBody(updateCustomerSchema),
  updateCustomer
);

/** The ONLY retirement path: there is no DELETE route in this family. */
router.patch(
  '/:id/status',
  ...checkPermission('customers', 'canUpdate'),
  ...resolveScope,
  validateBody(customerStatusSchema),
  setCustomerStatus
);

export default router;
