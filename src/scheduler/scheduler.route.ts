import { NextFunction, Request, RequestHandler, Response, Router } from 'express';
import cron, { ScheduledTask } from 'node-cron';
import { logger } from '../../lib/logger';
import { BillersService } from '../billers/billers.service';
import { authenticate } from '../../lib/middleware/authenticate';
import { requireAdminRole } from '../../lib/middleware/authorize';
import { validate } from '../../lib/middleware/validate';
import { SchedulerController } from './scheduler.controller';
import { runBatchBodySchema } from './scheduler.model';
import { schedulerService } from './scheduler.service';

function asyncHandler(
  fn: (req: Request, res: Response, next: NextFunction) => Promise<void>
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch(next);
  };
}

const controller = new SchedulerController();

export const adminSchedulerRouter = Router();
adminSchedulerRouter.use(authenticate);

adminSchedulerRouter.get(
  '/status',
  requireAdminRole('ADMIN_OPS', 'ADMIN_BIZ', 'SUPER_ADMIN'),
  asyncHandler(controller.getStatus)
);
adminSchedulerRouter.post(
  '/run-reminders',
  requireAdminRole('ADMIN_OPS', 'SUPER_ADMIN'),
  validate({ body: runBatchBodySchema }),
  asyncHandler(controller.runReminders)
);
adminSchedulerRouter.post(
  '/run-debits',
  requireAdminRole('ADMIN_OPS', 'SUPER_ADMIN'),
  validate({ body: runBatchBodySchema }),
  asyncHandler(controller.runDebits)
);

let scheduledTasks: ScheduledTask[] = [];

/**
 * Registers daily Asia/Jakarta cron jobs (05:00 reminders, 05:15 debits) when enabled
 * outside of Jest test execution.
 */
export function startSchedulerCronJobs(): void {
  if (process.env.NODE_ENV === 'test' || process.env.SCHEDULER_ENABLED !== 'true') {
    return;
  }
  if (scheduledTasks.length > 0) {
    return;
  }

  const timezone = process.env.TZ || 'Asia/Jakarta';

  const reminderTask = cron.schedule(
    '0 5 * * *',
    () => {
      void schedulerService.runReminderBatch().catch((err) => {
        logger.error('Cron DAILY_REMINDERS failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },
    { timezone }
  );

  const debitTask = cron.schedule(
    '15 5 * * *',
    () => {
      void schedulerService.runDailyDebitBatch().catch((err) => {
        logger.error('Cron DAILY_AUTO_DEBIT failed', {
          error: err instanceof Error ? err.message : String(err),
        });
      });
    },
    { timezone }
  );

  // Every minute: reactivate MAINTENANCE billers whose scheduled REACTIVATE_AT has passed.
  const billersService = new BillersService();
  const reactivateTask = cron.schedule(
    '* * * * *',
    () => {
      void billersService
        .reactivateDueBillers()
        .then((codes) => {
          if (codes.length > 0) {
            logger.info('Billers reactivated from scheduled maintenance', { billers: codes });
          }
        })
        .catch((err) => {
          logger.error('Cron BILLER_REACTIVATION failed', {
            error: err instanceof Error ? err.message : String(err),
          });
        });
    },
    { timezone }
  );

  scheduledTasks = [reminderTask, debitTask, reactivateTask];
  logger.info('Scheduler cron jobs registered', {
    timezone,
    jobs: ['0 5 * * *', '15 5 * * *', '* * * * * (biller reactivation)'],
  });
}

/** Stops and clears registered node-cron jobs during graceful shutdown. */
export function stopSchedulerCronJobs(): void {
  for (const task of scheduledTasks) {
    task.stop();
  }
  scheduledTasks = [];
}

export default adminSchedulerRouter;
