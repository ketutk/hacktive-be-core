import { Request, Response, Router } from 'express';
import { sendSuccess } from '../lib/response';
import authRouter from './auth/auth.route';
import adminUsersRouter from './admin-users/admin-users.route';
import accountsRouter from './accounts/accounts.route';
import adminAnalyticsRouter from './analytics/analytics.route';
import { adminBillersRouter, customerBillersRouter } from './billers/billers.route';
import adminDashboardRouter from './dashboard/dashboard.route';
import {
  adminNotificationsRouter,
  customerNotificationsRouter,
} from './notifications/notifications.route';
import adminSchedulerRouter from './scheduler/scheduler.route';
import subscriptionsRouter from './subscriptions/subscriptions.route';
import {
  adminTransactionsRouter,
  customerTransactionsRouter,
} from './transactions/transactions.route';

const apiV1Router = Router();

apiV1Router.get('/', (_req: Request, res: Response) => {
  sendSuccess(res, 200, 'wondr SubSync API v1 is running', {
    service: 'wondr-subsync-core-be',
    version: '1.0.0',
    status: 'ok',
  });
});

// Implemented feature modules
apiV1Router.use('/auth', authRouter);
apiV1Router.use('/accounts', accountsRouter);
apiV1Router.use('/billers', customerBillersRouter);
apiV1Router.use('/admin/billers', adminBillersRouter);
apiV1Router.use('/subscriptions', subscriptionsRouter);
apiV1Router.use('/notifications', customerNotificationsRouter);
apiV1Router.use('/admin/notifications', adminNotificationsRouter);
apiV1Router.use('/transactions', customerTransactionsRouter);
apiV1Router.use('/admin/transactions', adminTransactionsRouter);
apiV1Router.use('/admin/scheduler', adminSchedulerRouter);
apiV1Router.use('/admin/analytics', adminAnalyticsRouter);
apiV1Router.use('/admin/dashboard', adminDashboardRouter);
apiV1Router.use('/admin/users', adminUsersRouter);

export default apiV1Router;
