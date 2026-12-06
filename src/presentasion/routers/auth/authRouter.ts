import { Router } from 'express';
import { authenticate } from '../../../middleware/auth';
import { validateBody } from '../../../middleware/validate';
import { changePasswordSchema, loginSchema, refreshSchema } from '../../../domain/auth/validation';
import { changePassword, getMe, login, logout, refresh } from '../../http/authHandler';

const router = Router();

router.post('/login', validateBody(loginSchema), login);
router.post('/refresh', validateBody(refreshSchema), refresh);
// Logout needs a valid session so it knows which token_version to bump.
router.post('/logout', authenticate, logout);
router.get('/me', authenticate, getMe);
// The cashier's OWN password door: a session plus the current password, no
// menu permission. Deliberately separate from PUT /api/employees/:id/password,
// which is the operator resetting someone ELSE and needs `employees.canUpdate`.
router.post('/change-password', authenticate, validateBody(changePasswordSchema), changePassword);

export default router;
