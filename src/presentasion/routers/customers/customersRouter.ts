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
  retireMembership,
  setCustomerStatus,
  updateCustomer,
} from '../../http/customerHandler';
import { getCustomerLoyalty } from '../../http/loyaltyHandler';
import { getCustomerLoadPromo } from '../../http/loadPromoHandler';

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

/**
 * GET /api/customers/:id/loyalty — Wave 7 live loyalty counter.
 *
 * Declared BEFORE the `/:id` family below so Express does not read `loyalty`
 * as an id (same rule as `/api/orders/:id/receipt`). The loyalty READ is
 * guarded by the `loyalty` key (not `customers`): the kasir customer screen
 * holds loyalty R while a customer-write grant alone must not reveal
 * counters. Branch scope comes from `resolveScope`, and a customer outside
 * the caller's branch is a 404 (never a 403 that confirms the id).
 */
router.get('/:id/loyalty', ...checkPermission('loyalty', 'canRead'), ...resolveScope, getCustomerLoyalty);

/**
 * GET /api/customers/:id/load-promo — Wave 13 live LOAD promo reward status.
 *
 * Declared next to the loyalty route and BEFORE the `/:id` family for the same
 * reason: Express would otherwise read `load-promo` as an id. Guarded by the
 * `loadPromo` key (not `customers`) because the kasir customer screen holds
 * loadPromo R while a customer-write grant alone must not reveal rewards.
 */
router.get('/:id/load-promo', ...checkPermission('loadPromo', 'canRead'), ...resolveScope, getCustomerLoadPromo);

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

/** The retirement path for the customer RECORD: a status flip, never a delete. */
router.patch(
  '/:id/status',
  ...checkPermission('customers', 'canUpdate'),
  ...resolveScope,
  validateBody(customerStatusSchema),
  setCustomerStatus
);

/**
 * DELETE /api/customers/:id/membership — remove the MEMBERSHIP, not the person.
 *
 * Guarded by `canDelete` on `customers`, not `canUpdate`: unchecking `isMember`
 * on the edit form is the harmless direction (a customer becomes eligible), and
 * this is the direction that TAKES something away, so it gets the sharper
 * grant. It does not delete a row — there is no row to delete. `is_member`
 * drops to 0, the customer record survives, every historical nota keeps its
 * `customer_id` and its printed name snapshot, and the CUST-<NNN> code stays
 * reserved instead of being handed to a different person.
 *
 * Answers 409 while the member still holds redeemable rewards (see the
 * usecase); `?force=true` forfeits them and reports what was given up.
 */
router.delete(
  '/:id/membership',
  ...checkPermission('customers', 'canDelete'),
  ...resolveScope,
  retireMembership
);

export default router;
