import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import { authenticate } from '../../lib/middleware/authenticate';
import { requireAdminRole, requireCustomer } from '../../lib/middleware/authorize';
import { validate } from '../../lib/middleware/validate';
import { TransactionsController } from './transactions.controller';
import {
  auditSearchQuerySchema,
  listCustomerTransactionsQuerySchema,
  listRetryQueueQuerySchema,
  transactionIdParamSchema,
} from './transactions.model';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const controller = new TransactionsController();

export const customerTransactionsRouter = Router();
customerTransactionsRouter.use(authenticate, requireCustomer);

customerTransactionsRouter.get(
  '/',
  validate({ query: listCustomerTransactionsQuerySchema }),
  asyncHandler(controller.listCustomerTransactions)
);
customerTransactionsRouter.get(
  '/:transactionId/receipt',
  validate({ params: transactionIdParamSchema }),
  asyncHandler(controller.getCustomerReceipt)
);

export const adminTransactionsRouter = Router();
adminTransactionsRouter.use(authenticate, requireAdminRole('ADMIN_OPS', 'SUPER_ADMIN'));

// Static routes MUST be registered strictly before parameterized /:transactionId/retry
adminTransactionsRouter.get('/batches/today', asyncHandler(controller.getTodayBatchSummary));
adminTransactionsRouter.get(
  '/retry-queue',
  validate({ query: listRetryQueueQuerySchema }),
  asyncHandler(controller.listRetryQueue)
);
adminTransactionsRouter.get('/retry-queue/summary', asyncHandler(controller.getRetryQueueSummary));
adminTransactionsRouter.post('/retry-queue', asyncHandler(controller.processRetryQueue));
adminTransactionsRouter.get(
  '/audit',
  validate({ query: auditSearchQuerySchema }),
  asyncHandler(controller.getAuditTrail)
);
adminTransactionsRouter.post(
  '/:transactionId/retry',
  validate({ params: transactionIdParamSchema }),
  asyncHandler(controller.retryTransaction)
);
