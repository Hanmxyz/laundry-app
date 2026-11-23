import { Router } from 'express';
import { authenticate } from '../../../middleware/auth';
import { validateBody } from '../../../middleware/validate';
import { loginSchema, refreshSchema } from '../../../domain/auth/validation';
import { getMe, login, logout, refresh } from '../../http/authHandler';

const router = Router();

router.post('/login', validateBody(loginSchema), login);
router.post('/refresh', validateBody(refreshSchema), refresh);
// Logout needs a valid session so it knows which token_version to bump.
router.post('/logout', authenticate, logout);
router.get('/me', authenticate, getMe);

export default router;
