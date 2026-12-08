import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createOrderSchema,
  createPaymentSchema,
  orderStatusSchema,
} from '../../../domain/orders/validation';
import { createVoidRequestSchema } from '../../../domain/voidRequests/validation';
import {
  createOrder,
  createPayment,
  getOrder,
  getOrderReceipt,
  listOrders,
  previewOrder,
  updateOrderStatus,
} from '../../http/orderHandler';
import { createVoidRequest } from '../../http/voidRequestHandler';

const router = Router();

/**
 * Orders are TENANT-SCOPED: a nota belongs to exactly one branch, so there is no
 * `superAdminOnly` layer. The central office reads the same rows by selecting a
 * branch with `X-Branch-Id`.
 *
 * Route ORDER matters: `/:id/receipt` is declared before `/:id`, otherwise the
 * literal segment is swallowed by the id parameter.
 */

/** GET /api/orders — scoped list, filterable by status, customer and date range. */
router.get('/', ...checkPermission('orders', 'canRead'), ...resolveScope, listOrders);

/** POST /api/orders — write a nota. Refused with 409 when no shift is open. */
router.post(
  '/',
  ...checkPermission('orders', 'canCreate'),
  ...resolveScope,
  validateBody(createOrderSchema),
  createOrder
);

/**
 * POST /api/orders/preview — the SAME body as POST /api/orders, priced and
 * validated, writing nothing.
 *
 * Read-only, and it reuses `createOrderSchema` verbatim rather than owning a
 * second schema: two schemas would eventually accept different bodies, and the
 * till would then preview a cart it cannot create (or worse, create one it never
 * previewed). One schema, one body, one money path.
 *
 * Declared right after `POST /` so the two sit together and nobody adds a body
 * field to one without seeing the other.
 */
router.post(
  '/preview',
  ...checkPermission('orders', 'canCreate'),
  ...resolveScope,
  validateBody(createOrderSchema),
  previewOrder
);

/** GET /api/orders/:id/receipt — MUST stay above `/:id`. */
router.get(
  '/:id/receipt',
  ...checkPermission('orders', 'canRead'),
  ...resolveScope,
  getOrderReceipt
);

/** POST /api/orders/:id/payments — settle the balance. Guarded by the payments menu. */
router.post(
  '/:id/payments',
  ...checkPermission('payments', 'canCreate'),
  ...resolveScope,
  validateBody(createPaymentSchema),
  createPayment
);

/** POST /api/orders/:id/void-requests — the cashier asks to void this nota.
 *  Guarded by the voidRequests menu (a requester needs canCreate there). */
router.post(
  '/:id/void-requests',
  ...checkPermission('voidRequests', 'canCreate'),
  ...resolveScope,
  validateBody(createVoidRequestSchema),
  createVoidRequest
);

/** PATCH /api/orders/:id/status — chain transitions and cancellation. */
router.patch(
  '/:id/status',
  ...checkPermission('orders', 'canUpdate'),
  ...resolveScope,
  validateBody(orderStatusSchema),
  updateOrderStatus
);

/** GET /api/orders/:id — detail with items and payments; 404 outside scope. */
router.get('/:id', ...checkPermission('orders', 'canRead'), ...resolveScope, getOrder);

export default router;
