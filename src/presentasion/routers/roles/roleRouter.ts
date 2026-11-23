import { Router } from 'express';
import { checkPermission } from '../../../middleware/permission';
import { listRoles } from '../../http/roleHandler';

const router = Router();

/**
 * GET /api/roles — READ-ONLY. Populates the role picker on the user form.
 * There is no write side for roles in this phase; the grant matrix is a later
 * task.
 */
router.get('/', ...checkPermission('roles', 'canRead'), listRoles);

export default router;
