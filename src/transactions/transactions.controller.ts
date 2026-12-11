import { Request, Response } from 'express';
import { sendPaginated, sendSuccess } from '../../lib/response';
import {
  AuditSearchQueryDTO,
  ListCustomerTransactionsQueryDTO,
  ListRetryQueueQueryDTO,
} from './transactions.model';
import { transactionsService, TransactionsService } from './transactions.service';

/**
 * Express controller handling customer transaction history/receipts
 * and Admin Ops direct debit retry, batch monitoring, and audit trail endpoints.
 */
export class TransactionsController {
  constructor(private readonly service: TransactionsService = transactionsService) {}

  // =========================================================================
  // Customer Endpoints (/api/v1/transactions)
  // =========================================================================

  listCustomerTransactions = async (req: Request, res: Response): Promise<void> => {
    const query = req.query as unknown as ListCustomerTransactionsQueryDTO;
    const result = await this.service.listCustomerTransactions(req.auth!.sub, query);
    sendPaginated(res, 200, 'Transactions retrieved', result.data, result.meta);
  };

  getCustomerReceipt = async (req: Request, res: Response): Promise<void> => {
    const transactionId = Number(req.params.transactionId);
    const receipt = await this.service.getCustomerReceipt(req.auth!.sub, transactionId);
    sendSuccess(res, 200, 'Transaction receipt retrieved', receipt);
  };

  // =========================================================================
  // Admin Ops Endpoints (/api/v1/admin/transactions)
  // =========================================================================

  getTodayBatchSummary = async (_req: Request, res: Response): Promise<void> => {
    const summary = await this.service.getTodayBatchSummary();
    sendSuccess(res, 200, "Today's batch summary retrieved", summary);
  };

  listRetryQueue = async (req: Request, res: Response): Promise<void> => {
    const query = req.query as unknown as ListRetryQueueQueryDTO;
    const result = await this.service.listRetryQueue(query);
    sendPaginated(res, 200, 'Retry queue retrieved', result.data, result.meta);
  };

  getRetryQueueSummary = async (_req: Request, res: Response): Promise<void> => {
    const result = await this.service.getRetryQueueSummary();
    sendSuccess(res, 200, 'Retry queue summary retrieved', result);
  };

  processRetryQueue = async (_req: Request, res: Response): Promise<void> => {
    const result = await this.service.processRetryQueue();
    sendSuccess(res, 200, 'Retry queue processed', result);
  };

  getAuditTrail = async (req: Request, res: Response): Promise<void> => {
    const query = req.query as unknown as AuditSearchQueryDTO;
    const audit = await this.service.getAuditTrail(query);
    sendSuccess(res, 200, 'Customer audit trail retrieved', audit);
  };

  retryTransaction = async (req: Request, res: Response): Promise<void> => {
    const transactionId = Number(req.params.transactionId);
    const result = await this.service.retryTransaction(transactionId);
    sendSuccess(res, 200, 'Transaction retry executed', result);
  };
}
