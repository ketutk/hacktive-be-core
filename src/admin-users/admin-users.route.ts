import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { authenticate } from '../../lib/middleware/authenticate';
import { requireAdminRole } from '../../lib/middleware/authorize';
import { validate } from '../../lib/middleware/validate';
import { sendPaginated, sendSuccess } from '../../lib/response';
import {
  adminIdParamSchema,
  changeOwnPasswordSchema,
  createAdminUserSchema,
  listAdminUsersQuerySchema,
  ListAdminUsersQueryDTO,
  updateAdminUserSchema,
  updateOwnProfileSchema,
} from './admin-users.model';
import { AdminUsersService } from './admin-users.service';

function asyncHandler(fn: (req: Request, res: Response) => Promise<void>): RequestHandler {
  return (req, res, next: NextFunction) => {
    Promise.resolve(fn(req, res)).catch(next);
  };
}

const service = new AdminUsersService();
const anyAdmin = requireAdminRole('ADMIN_OPS', 'ADMIN_BIZ', 'SUPER_ADMIN');
const superAdmin = requireAdminRole('SUPER_ADMIN');

const router = Router();
router.use(authenticate);

// Own profile: every admin role. Declared before /:adminId so "me" is not parsed as an id.
router.patch(
  '/me',
  anyAdmin,
  validate({ body: updateOwnProfileSchema }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, 200, 'Profile updated', await service.updateOwnProfile(req.auth!.sub, req.body));
  })
);
router.patch(
  '/me/password',
  anyAdmin,
  validate({ body: changeOwnPasswordSchema }),
  asyncHandler(async (req, res) => {
    await service.changeOwnPassword(req.auth!.sub, req.body);
    sendSuccess(res, 200, 'Password changed', null);
  })
);

// Admin user management: SUPER_ADMIN only.
router.get(
  '/',
  superAdmin,
  validate({ query: listAdminUsersQuerySchema }),
  asyncHandler(async (req, res) => {
    const { items, meta } = await service.list(req.query as unknown as ListAdminUsersQueryDTO);
    sendPaginated(res, 200, 'Admin users retrieved', items, meta);
  })
);
router.post(
  '/',
  superAdmin,
  validate({ body: createAdminUserSchema }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, 201, 'Admin user created', await service.create(req.body));
  })
);
router.patch(
  '/:adminId',
  superAdmin,
  validate({ params: adminIdParamSchema, body: updateAdminUserSchema }),
  asyncHandler(async (req, res) => {
    sendSuccess(res, 200, 'Admin user updated', await service.update(req.auth!.sub, Number(req.params.adminId), req.body));
  })
);

export default router;
