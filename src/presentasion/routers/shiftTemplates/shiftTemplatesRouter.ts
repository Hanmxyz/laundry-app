import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { resolveScope } from '../../../middleware/branchScope';
import { validateBody } from '../../../middleware/validate';
import {
  createShiftTemplateSchema,
  shiftTemplateStatusSchema,
  updateShiftTemplateSchema,
} from '../../../domain/shiftTemplates/validation';
import {
  createShiftTemplate,
  getShiftTemplate,
  listShiftTemplates,
  setShiftTemplateStatus,
  updateShiftTemplate,
} from '../../http/shiftTemplateHandler';

const router = Router();

/**
 * Shift templates are TENANT-SCOPED: they belong to one branch, so there is NO
 * `superAdminOnly` here. A branch administrator manages its own shift windows;
 * the central office reaches the same routes by selecting a branch with
 * `X-Branch-Id`.
 */

/** GET /api/shift-templates — scoped list. */
router.get('/', ...checkPermission('shiftTemplates', 'canRead'), ...resolveScope, listShiftTemplates);

/** GET /api/shift-templates/:id — outside the caller's scope this is a 404, not a 403. */
router.get('/:id', ...checkPermission('shiftTemplates', 'canRead'), ...resolveScope, getShiftTemplate);

router.post(
  '/',
  ...checkPermission('shiftTemplates', 'canCreate'),
  ...resolveScope,
  validateBody(createShiftTemplateSchema),
  createShiftTemplate
);

router.put(
  '/:id',
  ...checkPermission('shiftTemplates', 'canUpdate'),
  ...resolveScope,
  validateBody(updateShiftTemplateSchema),
  updateShiftTemplate
);

/** The ONLY activation path: there is no DELETE route in this family. */
router.patch(
  '/:id/status',
  ...checkPermission('shiftTemplates', 'canUpdate'),
  ...resolveScope,
  validateBody(shiftTemplateStatusSchema),
  setShiftTemplateStatus
);

export default router;
