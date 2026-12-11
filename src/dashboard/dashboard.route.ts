import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { authenticate } from '../../lib/middleware/authenticate';
import { requireAdminRole } from '../../lib/middleware/authorize';
import { validate } from '../../lib/middleware/validate';
import { DashboardController } from './dashboard.controller';
import { incidentParamSchema, overviewQuerySchema } from './dashboard.model';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const controller = new DashboardController();

export const adminDashboardRouter = Router();
adminDashboardRouter.use(authenticate, requireAdminRole('ADMIN_OPS', 'ADMIN_BIZ', 'SUPER_ADMIN'));

adminDashboardRouter.get(
  '/overview',
  validate({ query: overviewQuerySchema }),
  asyncHandler(controller.getOverview)
);
adminDashboardRouter.get('/biller-health', asyncHandler(controller.getBillerHealth));
adminDashboardRouter.get(
  '/billers/:billerId/incident',
  validate({ params: incidentParamSchema }),
  asyncHandler(controller.getIncident)
);

export default adminDashboardRouter;
