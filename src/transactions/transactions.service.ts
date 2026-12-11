import { randomUUID } from 'crypto';
import { AppDataSource } from '../../db/data-source';
import { directApiClient } from '../../lib/direct-api-client';
import {
  AppError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
  UnprocessableEntityError,
} from '../../lib/errors';
import { logger } from '../../lib/logger';
import { Decimal, Money } from '../../lib/money';
import { AccountEntity } from '../accounts/accounts.model';
import { AccountsService } from '../accounts/accounts.service';
import { AdminUserEntity, UserEntity } from '../auth/auth.model';
import { BillerEntity } from '../billers/billers.model';
import { NotificationsService } from '../notifications/notifications.service';
import { SubscriptionMandateEntity } from '../subscriptions/subscriptions.model';
import {
  AuditAccountDTO,
  AuditCustomerDTO,
  AuditMandateDTO,
  AuditSearchQueryDTO,
  AuditTrailDTO,
  BatchSummaryDTO,
  ExecuteMandateDebitInput,
  FAILURE_GROUP_CODES,
  failureGroupOf,
  FailureGroup,
  ListCustomerTransactionsQueryDTO,
  RetryQueueSummaryDTO,
  ListRetryQueueQueryDTO,
  MAX_RETRY_COUNT,
  PaginatedRetryQueueResult,
  PaginatedTransactionsResult,
  parseFromDateBoundary,
  parseToDateBoundary,
  ProcessRetryQueueResultDTO,
  RetryQueueItemDTO,
  TransactionDTO,
  TransactionLogEntity,
  TransactionReceiptDTO,
} from './transactions.model';

function toIsoString(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function getWibTodayBounds(referenceDate: Date = new Date()): {
  businessDateWib: string;
  startUtc: Date;
  endUtc: Date;
} {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(referenceDate);

  const year = parts.find((p) => p.type === 'year')!.value;
  const month = parts.find((p) => p.type === 'month')!.value;
  const day = parts.find((p) => p.type === 'day')!.value;
  const businessDateWib = `${year}-${month}-${day}`;

  return {
    businessDateWib,
    startUtc: new Date(`${businessDateWib}T00:00:00.000+07:00`),
    endUtc: new Date(`${businessDateWib}T23:59:59.999+07:00`),
  };
}

function isTransientPartnerError(err: unknown): boolean {
  if (err instanceof ServiceUnavailableError) {
    return true;
  }
  if (err && typeof err === 'object') {
    const candidate = err as { statusCode?: unknown; code?: unknown };
    return (
      candidate.statusCode === 503 ||
      candidate.statusCode === 504 ||
      candidate.code === 'PARTNER_TIMEOUT' ||
      candidate.code === 'PARTNER_UNAVAILABLE'
    );
  }
  return false;
}

function getPartnerResponseCode(err: unknown): string {
  if (err && typeof err === 'object') {
    const candidate = err as { statusCode?: unknown; code?: unknown };
    if (candidate.code === 'PARTNER_TIMEOUT') {
      return '504';
    }
    if (candidate.code === 'PARTNER_UNAVAILABLE') {
      return '503';
    }
    if (typeof candidate.statusCode === 'number') {
      return String(candidate.statusCode);
    }
  }
  return '500';
}

function toTransactionDTO(
  tx: TransactionLogEntity,
  mandate?: SubscriptionMandateEntity | null,
  biller?: BillerEntity | null,
  account?: AccountEntity | null
): TransactionDTO {
  const resolvedMandate = mandate ?? tx.mandate ?? null;
  const resolvedBiller = biller ?? resolvedMandate?.biller ?? null;
  const resolvedAccount = account ?? resolvedMandate?.account ?? null;

  return {
    transactionId: tx.transactionId,
    mandateId: tx.mandateId,
    accountId: resolvedMandate?.accountId ?? resolvedAccount?.accountId ?? null,
    accountNumber: resolvedAccount?.accountNumber ?? null,
    billerId: resolvedMandate?.billerId ?? resolvedBiller?.billerId ?? null,
    billerCode: resolvedBiller?.billerCode ?? null,
    billerName: resolvedBiller?.displayName ?? null,
    category: resolvedBiller?.category ?? null,
    customerRefNumber: resolvedMandate?.customerRefNumber ?? null,
    amount: Money.toFixed2(tx.amount),
    feeAmount: Money.toFixed2(tx.feeAmount),
    totalDebited: Money.toFixed2(tx.totalDebited),
    status: tx.status,
    responseCode: tx.responseCode,
    failureReason: tx.failureReason,
    retryCount: tx.retryCount,
    idempotencyKey: tx.idempotencyKey,
    executedAt: toIsoString(tx.executedAt),
  };
}

function toRetryQueueItemDTO(
  tx: TransactionLogEntity,
  mandate?: SubscriptionMandateEntity | null,
  biller?: BillerEntity | null,
  account?: AccountEntity | null
): RetryQueueItemDTO {
  return {
    ...toTransactionDTO(tx, mandate, biller, account),
    maxRetries: MAX_RETRY_COUNT,
    remainingRetries: Math.max(0, MAX_RETRY_COUNT - tx.retryCount),
    customerName: mandate?.user?.fullName ?? null,
    failureGroup: failureGroupOf(tx.responseCode),
  };
}

function toAuditCustomerDTO(user: UserEntity): AuditCustomerDTO {
  return {
    userId: user.userId,
    cifNumber: user.cifNumber,
    email: user.email,
    fullName: user.fullName,
    phoneNumber: user.phoneNumber,
    status: user.status,
    createdAt: toIsoString(user.createdAt),
  };
}

function toAuditAccountDTO(account: AccountEntity): AuditAccountDTO {
  return {
    accountId: account.accountId,
    accountNumber: account.accountNumber,
    accountType: account.accountType,
    balance: Money.toFixed2(account.balance),
    currency: account.currency,
    status: account.status,
    createdAt: toIsoString(account.createdAt),
  };
}

function toAuditMandateDTO(
  mandate: SubscriptionMandateEntity,
  biller?: BillerEntity | null
): AuditMandateDTO {
  const resolvedBiller = biller ?? mandate.biller ?? null;
  return {
    mandateId: mandate.mandateId,
    accountId: mandate.accountId,
    billerId: mandate.billerId,
    billerCode: resolvedBiller?.billerCode ?? null,
    billerName: resolvedBiller?.displayName ?? null,
    customerRefNumber: mandate.customerRefNumber,
    billingCycleDay: mandate.billingCycleDay,
    biometricToken: mandate.biometricToken,
    isBiometricVerified: mandate.isBiometricVerified,
    status: mandate.status,
    lastDetectedAmount: Money.toFixed2(mandate.lastDetectedAmount),
    createdAt: toIsoString(mandate.createdAt),
  };
}

/**
 * Core direct debit engine managing two-phase atomic ledger execution,
 * partner charge calls, compensation refunds, retry queue processing,
 * daily WIB SLA summaries, customer receipts, and full ops audit trails.
 */
export class TransactionsService {
  constructor(
    private readonly accountsService = new AccountsService(),
    private readonly notificationsService = new NotificationsService()
  ) {}

  private async resolveMandateContext(mandateId: number): Promise<{
    mandate: SubscriptionMandateEntity;
    biller: BillerEntity;
    account: AccountEntity;
  }> {
    const mandate = await AppDataSource.getRepository(SubscriptionMandateEntity).findOne({
      where: { mandateId },
      relations: ['account', 'biller', 'user'],
    });

    if (!mandate) {
      throw new NotFoundError('MANDATE_NOT_FOUND', 'Subscription mandate not found');
    }

    if (mandate.status !== 'ACTIVE') {
      throw new ConflictError(
        'MANDATE_NOT_ACTIVE',
        `Subscription mandate is ${mandate.status} and cannot be debited`
      );
    }

    if (!mandate.isBiometricVerified) {
      throw new ConflictError(
        'MANDATE_NOT_VERIFIED',
        'Subscription mandate is not biometrically verified'
      );
    }

    const biller =
      mandate.biller ??
      (await AppDataSource.getRepository(BillerEntity).findOne({
        where: { billerId: mandate.billerId },
      }));
    if (!biller) {
      throw new NotFoundError('BILLER_NOT_FOUND', 'Linked biller not found');
    }
    if (biller.status !== 'ACTIVE') {
      throw new ServiceUnavailableError(
        'BILLER_NOT_ACTIVE',
        `Biller ${biller.displayName} is currently ${biller.status}`
      );
    }

    const account =
      mandate.account ??
      (await AppDataSource.getRepository(AccountEntity).findOne({
        where: { accountId: mandate.accountId },
      }));
    if (!account) {
      throw new NotFoundError('ACCOUNT_NOT_FOUND', 'Linked funding account not found');
    }

    return { mandate, biller, account };
  }

  private async hydrateTransactionRelations(
    tx: TransactionLogEntity
  ): Promise<{
    mandate: SubscriptionMandateEntity | null;
    biller: BillerEntity | null;
    account: AccountEntity | null;
  }> {
    const mandate =
      tx.mandate ??
      (await AppDataSource.getRepository(SubscriptionMandateEntity).findOne({
        where: { mandateId: tx.mandateId },
        relations: ['biller', 'account'],
      }));

    const biller =
      mandate?.biller ??
      (mandate
        ? await AppDataSource.getRepository(BillerEntity).findOne({
            where: { billerId: mandate.billerId },
          })
        : null);

    const account =
      mandate?.account ??
      (mandate
        ? await AppDataSource.getRepository(AccountEntity).findOne({
            where: { accountId: mandate.accountId },
          })
        : null);

    return { mandate, biller, account };
  }

  private async hydrateTransactionDTO(tx: TransactionLogEntity): Promise<TransactionDTO> {
    const { mandate, biller, account } = await this.hydrateTransactionRelations(tx);
    return toTransactionDTO(tx, mandate, biller, account);
  }

  private async refundAccountInTransaction(accountId: number, amount: Decimal): Promise<void> {
    const refundQr = AppDataSource.createQueryRunner();
    await refundQr.connect();
    await refundQr.startTransaction();
    try {
      await this.accountsService.creditAccountAtomic(refundQr, accountId, amount);
      await refundQr.commitTransaction();
    } catch (refundErr) {
      try {
        await refundQr.rollbackTransaction();
      } catch {
        // Preserve original failure trace
      }
      logger.error('Compensation refund failed after partner charge error', {
        accountId,
        amount: Money.toFixed2(amount),
        error: refundErr instanceof Error ? refundErr.message : String(refundErr),
      });
      throw refundErr;
    } finally {
      await refundQr.release();
    }
  }

  private async notifyCustomerDebitOutcome(
    tx: TransactionLogEntity,
    mandate: SubscriptionMandateEntity,
    biller: BillerEntity,
    eventType: 'DEBIT_SUCCESS' | 'DEBIT_FAILED'
  ): Promise<void> {
    try {
      const totalStr = Money.toFixed2(tx.totalDebited);
      const isSuccess = eventType === 'DEBIT_SUCCESS';
      await this.notificationsService.send({
        userId: mandate.userId,
        category: 'TRANSACTION',
        eventType,
        title: isSuccess
          ? `Auto-Debit Successful: ${biller.displayName}`
          : `Auto-Debit Failed: ${biller.displayName}`,
        body: isSuccess
          ? `Rp ${totalStr} has been debited for your ${biller.displayName} subscription.`
          : `Auto-debit of Rp ${totalStr} for ${biller.displayName} failed (${tx.failureReason ?? 'Transaction declined'}).`,
        referenceType: 'TRANSACTION',
        referenceId: String(tx.transactionId),
        metadata: {
          transactionId: tx.transactionId,
          mandateId: mandate.mandateId,
          billerCode: biller.billerCode,
          totalDebited: totalStr,
          status: tx.status,
          responseCode: tx.responseCode,
        },
      });
    } catch (err) {
      logger.warn('Non-blocking customer transaction notification failed', {
        transactionId: tx.transactionId,
        userId: mandate.userId,
        eventType,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async notifyOpsAdminsRetryQueue(
    tx: TransactionLogEntity,
    mandate: SubscriptionMandateEntity,
    biller: BillerEntity
  ): Promise<void> {
    try {
      const activeOpsAdmins = await AppDataSource.getRepository(AdminUserEntity).find({
        where: { role: 'ADMIN_OPS', status: 'ACTIVE' },
      });

      const totalStr = Money.toFixed2(tx.totalDebited);
      for (const admin of activeOpsAdmins) {
        try {
          await this.notificationsService.send({
            adminId: admin.adminId,
            category: 'OPERATIONS',
            eventType: 'RETRY_QUEUE_ALERT',
            title: `Retry Queue Alert: ${biller.displayName}`,
            body: `Transaction #${tx.transactionId} (Mandate #${mandate.mandateId}, Rp ${totalStr}) queued for retry: ${tx.failureReason ?? 'Transient partner error'}.`,
            referenceType: 'TRANSACTION',
            referenceId: String(tx.transactionId),
            channel: 'IN_APP',
            metadata: {
              transactionId: tx.transactionId,
              mandateId: mandate.mandateId,
              billerCode: biller.billerCode,
              retryCount: tx.retryCount,
              responseCode: tx.responseCode,
            },
          });
        } catch (err) {
          logger.warn('Non-blocking admin ops retry notification failed', {
            adminId: admin.adminId,
            transactionId: tx.transactionId,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    } catch (err) {
      logger.warn('Failed querying active ADMIN_OPS users for retry notification', {
        transactionId: tx.transactionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Shared two-phase debit + external partner charge pipeline used by both
   * initial scheduled executions and subsequent retry executions.
   */
  private async executeTwoPhaseDebit(params: {
    mandate: SubscriptionMandateEntity;
    biller: BillerEntity;
    account: AccountEntity;
    amount: Decimal;
    feeAmount: Decimal;
    totalDebited: Decimal;
    idempotencyKey: string;
    existingTx?: TransactionLogEntity;
  }): Promise<TransactionDTO> {
    const {
      mandate,
      biller,
      account,
      amount,
      feeAmount,
      totalDebited,
      idempotencyKey,
      existingTx,
    } = params;

    const isRetry = Boolean(existingTx);
    const nextRetryCount = existingTx ? existingTx.retryCount + 1 : 0;
    const txRepo = AppDataSource.getRepository(TransactionLogEntity);
    const mandateRepo = AppDataSource.getRepository(SubscriptionMandateEntity);

    // Phase A: Pessimistic write lock on account, atomic debit, and PENDING ledger record
    let committedTx: TransactionLogEntity;
    const queryRunner = AppDataSource.createQueryRunner();
    await queryRunner.connect();
    await queryRunner.startTransaction();

    try {
      await this.accountsService.debitAccountAtomic(queryRunner, mandate.accountId, totalDebited);

      const qrTxRepo = queryRunner.manager.getRepository(TransactionLogEntity);
      if (existingTx) {
        existingTx.status = 'PENDING';
        existingTx.retryCount = nextRetryCount;
        existingTx.responseCode = null;
        existingTx.failureReason = null;
        existingTx.executedAt = new Date();
        committedTx = await qrTxRepo.save(existingTx);
      } else {
        const pendingTx = qrTxRepo.create({
          mandateId: mandate.mandateId,
          amount,
          feeAmount,
          totalDebited,
          status: 'PENDING',
          responseCode: null,
          failureReason: null,
          retryCount: 0,
          idempotencyKey,
          executedAt: new Date(),
        });
        committedTx = await qrTxRepo.save(pendingTx);
      }

      await queryRunner.commitTransaction();
    } catch (err) {
      try {
        await queryRunner.rollbackTransaction();
      } catch {
        // Ignore rollback errors during error handling
      }

      const isAccountRuleFailure =
        err instanceof UnprocessableEntityError ||
        (err instanceof ConflictError && err.code === 'ACCOUNT_NOT_ELIGIBLE');

      if (isAccountRuleFailure) {
        const failureReason = err instanceof Error ? err.message : 'Account debit declined';
        let failedRecord: TransactionLogEntity;
        if (existingTx) {
          existingTx.status = 'FAILED';
          existingTx.retryCount = nextRetryCount;
          existingTx.responseCode = '422';
          existingTx.failureReason = failureReason;
          existingTx.executedAt = new Date();
          failedRecord = await txRepo.save(existingTx);
        } else {
          failedRecord = await txRepo.save(
            txRepo.create({
              mandateId: mandate.mandateId,
              amount,
              feeAmount,
              totalDebited,
              status: 'FAILED',
              responseCode: '422',
              failureReason,
              retryCount: 0,
              idempotencyKey,
              executedAt: new Date(),
            })
          );
        }

        await this.notifyCustomerDebitOutcome(failedRecord, mandate, biller, 'DEBIT_FAILED');
        return toTransactionDTO(failedRecord, mandate, biller, account);
      }

      // Lock contention (ORA-00054) or unexpected DB failure: abort cleanly without saving log
      throw err;
    } finally {
      await queryRunner.release();
    }

    // Phase B: Lock released before calling external biller API
    try {
      const chargeResult = await directApiClient.chargeBill(biller.endpointUrl, {
        idempotencyKey: committedTx.idempotencyKey,
        customerRefNumber: mandate.customerRefNumber,
        amount: Money.toFixed2(amount),
      });

      committedTx.status = 'SUCCESS';
      committedTx.responseCode = chargeResult.responseCode || '200';
      committedTx.failureReason = null;
      committedTx.executedAt = new Date();
      const settledTx = await txRepo.save(committedTx);

      if (!Money.eq(mandate.lastDetectedAmount, amount)) {
        mandate.lastDetectedAmount = amount;
        await mandateRepo.save(mandate);
      }

      await this.notifyCustomerDebitOutcome(settledTx, mandate, biller, 'DEBIT_SUCCESS');
      return toTransactionDTO(settledTx, mandate, biller, account);
    } catch (err) {
      await this.refundAccountInTransaction(mandate.accountId, totalDebited);

      const errMessage = err instanceof Error ? err.message : String(err);
      const responseCode = getPartnerResponseCode(err);

      if (isTransientPartnerError(err)) {
        if (isRetry && nextRetryCount >= MAX_RETRY_COUNT) {
          committedTx.status = 'FAILED';
          committedTx.responseCode = responseCode;
          committedTx.failureReason = `Max retry attempts exceeded (${MAX_RETRY_COUNT}): ${errMessage}`;
          committedTx.executedAt = new Date();
          const maxedTx = await txRepo.save(committedTx);
          await this.notifyCustomerDebitOutcome(maxedTx, mandate, biller, 'DEBIT_FAILED');
          return toTransactionDTO(maxedTx, mandate, biller, account);
        }

        committedTx.status = 'RETRY_QUEUE';
        committedTx.responseCode = responseCode;
        committedTx.failureReason = errMessage;
        committedTx.executedAt = new Date();
        const queuedTx = await txRepo.save(committedTx);
        await this.notifyOpsAdminsRetryQueue(queuedTx, mandate, biller);
        return toTransactionDTO(queuedTx, mandate, biller, account);
      }

      committedTx.status = 'FAILED';
      committedTx.responseCode = responseCode;
      committedTx.failureReason = errMessage;
      committedTx.executedAt = new Date();
      const failedTx = await txRepo.save(committedTx);
      await this.notifyCustomerDebitOutcome(failedTx, mandate, biller, 'DEBIT_FAILED');
      return toTransactionDTO(failedTx, mandate, biller, account);
    }
  }

  /**
   * Executes a single direct debit cycle for an active, biometrically verified mandate.
   * Supports optional caller-provided idempotencyKey (short-circuiting on SUCCESS,
   * rejecting in-flight PENDING with 409 TRANSACTION_IN_PROGRESS).
   */
  async executeMandateDebit(
    input: number | ExecuteMandateDebitInput
  ): Promise<TransactionDTO> {
    const mandateId = typeof input === 'number' ? input : input.mandateId;
    const suppliedKey = typeof input === 'number' ? undefined : input.idempotencyKey;

    if (suppliedKey) {
      const existingByKey = await AppDataSource.getRepository(TransactionLogEntity).findOne({
        where: { idempotencyKey: suppliedKey },
        relations: ['mandate', 'mandate.biller', 'mandate.account'],
      });
      if (existingByKey) {
        if (existingByKey.status === 'PENDING') {
          throw new ConflictError(
            'TRANSACTION_IN_PROGRESS',
            'Transaction with this idempotencyKey is currently in progress'
          );
        }
        if (existingByKey.status === 'SUCCESS') {
          return this.hydrateTransactionDTO(existingByKey);
        }
      }
    }

    const { mandate, biller, account } = await this.resolveMandateContext(mandateId);

    let amount: Decimal;
    if (biller.billingNature === 'FIXED') {
      amount = Money.from(biller.fixedAmount);
    } else {
      const inquiry = await directApiClient.inquiryBill(biller.endpointUrl, {
        billerCode: biller.billerCode,
        customerRefNumber: mandate.customerRefNumber,
      });
      amount = Money.from(inquiry.amount);
    }

    // Customer is charged ONLY principal + bniFee; merchantFee is never billed to customer
    const feeAmount = Money.from(biller.bniFee);
    const totalDebited = Money.add(amount, feeAmount);
    const idempotencyKey = suppliedKey ?? `TX-${mandate.mandateId}-${randomUUID()}`;

    return this.executeTwoPhaseDebit({
      mandate,
      biller,
      account,
      amount,
      feeAmount,
      totalDebited,
      idempotencyKey,
    });
  }

  /**
   * Retries a RETRY_QUEUE or recoverable FAILED transaction preserving the exact
   * original idempotency key and billed amounts, capped at MAX_RETRY_COUNT.
   */
  async retryTransaction(transactionId: number): Promise<TransactionDTO> {
    const txRepo = AppDataSource.getRepository(TransactionLogEntity);
    const existingTx = await txRepo.findOne({
      where: { transactionId },
      relations: ['mandate', 'mandate.account', 'mandate.biller'],
    });

    if (!existingTx) {
      throw new NotFoundError('NOT_FOUND', 'Transaction not found');
    }

    if (existingTx.status === 'SUCCESS' || existingTx.status === 'PENDING') {
      throw new ConflictError(
        'TRANSACTION_NOT_RETRYABLE',
        `Transaction with status ${existingTx.status} cannot be retried`
      );
    }

    if (existingTx.status === 'FAILED' && existingTx.retryCount >= MAX_RETRY_COUNT) {
      throw new ConflictError(
        'MAX_RETRY_EXCEEDED',
        `Transaction has already exceeded maximum retry attempts (${MAX_RETRY_COUNT})`
      );
    }

    const { mandate, biller, account } = await this.resolveMandateContext(existingTx.mandateId);

    return this.executeTwoPhaseDebit({
      mandate,
      biller,
      account,
      amount: Money.from(existingTx.amount),
      feeAmount: Money.from(existingTx.feeAmount),
      totalDebited: Money.from(existingTx.totalDebited),
      idempotencyKey: existingTx.idempotencyKey,
      existingTx,
    });
  }

  /**
   * Sweeps all eligible RETRY_QUEUE transactions (retryCount < MAX_RETRY_COUNT)
   * and executes retry attempts sequentially.
   */
  async processRetryQueue(): Promise<ProcessRetryQueueResultDTO> {
    const queued = await AppDataSource.getRepository(TransactionLogEntity)
      .createQueryBuilder('t')
      .where('t.status = :status', { status: 'RETRY_QUEUE' })
      .andWhere('t.retryCount < :maxRetry', { maxRetry: MAX_RETRY_COUNT })
      .orderBy('t.executedAt', 'ASC')
      .addOrderBy('t.transactionId', 'ASC')
      .getMany();

    const items: TransactionDTO[] = [];
    let succeededCount = 0;
    let requeuedCount = 0;
    let failedCount = 0;

    for (const tx of queued) {
      try {
        const result = await this.retryTransaction(tx.transactionId);
        items.push(result);
        if (result.status === 'SUCCESS') {
          succeededCount += 1;
        } else if (result.status === 'RETRY_QUEUE') {
          requeuedCount += 1;
        } else {
          failedCount += 1;
        }
      } catch (err) {
        logger.error('Failed processing queued transaction during retry sweep', {
          transactionId: tx.transactionId,
          error: err instanceof Error ? err.message : String(err),
        });
        failedCount += 1;
      }
    }

    return {
      processedCount: queued.length,
      succeededCount,
      requeuedCount,
      failedCount,
      items,
    };
  }

  /** Lists paginated transactions strictly scoped to the authenticated customer's mandates. */
  async listCustomerTransactions(
    userId: number,
    query: ListCustomerTransactionsQueryDTO
  ): Promise<PaginatedTransactionsResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;

    const qb = AppDataSource.getRepository(TransactionLogEntity)
      .createQueryBuilder('t')
      .leftJoinAndSelect('t.mandate', 'm')
      .leftJoinAndSelect('m.biller', 'b')
      .leftJoinAndSelect('m.account', 'a')
      .where('m.userId = :userId', { userId });

    if (query.status) {
      qb.andWhere('t.status = :status', { status: query.status });
    }
    if (query.mandateId !== undefined) {
      qb.andWhere('t.mandateId = :mandateId', { mandateId: query.mandateId });
    }
    if (query.fromDate) {
      qb.andWhere('t.executedAt >= :fromDate', { fromDate: parseFromDateBoundary(query.fromDate) });
    }
    if (query.toDate) {
      qb.andWhere('t.executedAt <= :toDate', { toDate: parseToDateBoundary(query.toDate) });
    }

    qb.orderBy('t.executedAt', 'DESC').addOrderBy('t.transactionId', 'DESC').skip(skip).take(limit);

    const [rows, total] = await qb.getManyAndCount();
    const data = await Promise.all(rows.map((row) => this.hydrateTransactionDTO(row)));

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  }

  /** Retrieves a detailed transaction receipt enforcing strict customer ownership (404 on IDOR). */
  async getCustomerReceipt(userId: number, transactionId: number): Promise<TransactionReceiptDTO> {
    const tx = await AppDataSource.getRepository(TransactionLogEntity).findOne({
      where: { transactionId },
      relations: ['mandate', 'mandate.biller', 'mandate.account'],
    });

    if (!tx) {
      throw new NotFoundError('NOT_FOUND', 'Transaction not found');
    }

    const { mandate, biller, account } = await this.hydrateTransactionRelations(tx);
    if (!mandate || mandate.userId !== userId) {
      throw new NotFoundError('NOT_FOUND', 'Transaction not found');
    }

    return {
      ...toTransactionDTO(tx, mandate, biller, account),
      accountType: account?.accountType ?? null,
      currency: account?.currency ?? null,
      billingCycleDay: mandate.billingCycleDay ?? null,
    };
  }

  /** Aggregates today's WIB (Asia/Jakarta UTC+7) transaction batch counts, volumes, and SLA rate. */
  async getTodayBatchSummary(): Promise<BatchSummaryDTO> {
    const { businessDateWib, startUtc, endUtc } = getWibTodayBounds();

    const rows = await AppDataSource.getRepository(TransactionLogEntity)
      .createQueryBuilder('t')
      .where('t.executedAt >= :fromDate', { fromDate: startUtc })
      .andWhere('t.executedAt <= :toDate', { toDate: endUtc })
      .getMany();

    let successCount = 0;
    let failedCount = 0;
    let retryQueueCount = 0;
    let pendingCount = 0;

    const settledAmounts: Decimal[] = [];
    const settledFees: Decimal[] = [];

    for (const row of rows) {
      switch (row.status) {
        case 'SUCCESS':
          successCount += 1;
          settledAmounts.push(Money.from(row.amount));
          settledFees.push(Money.from(row.feeAmount));
          break;
        case 'FAILED':
          failedCount += 1;
          break;
        case 'RETRY_QUEUE':
          retryQueueCount += 1;
          break;
        case 'PENDING':
          pendingCount += 1;
          break;
      }
    }

    const totalCount = rows.length;
    const slaSuccessRatePercent =
      totalCount === 0
        ? '0.00'
        : Money.toFixed2(Money.div(Money.mul(successCount, 100), totalCount));

    return {
      businessDateWib,
      counts: {
        total: totalCount,
        pending: pendingCount,
        success: successCount,
        failed: failedCount,
        retryQueue: retryQueueCount,
      },
      totalVolumeSettled: Money.toFixed2(Money.sum(settledAmounts)),
      totalBniFeeCollected: Money.toFixed2(Money.sum(settledFees)),
      slaSuccessRatePercent,
    };
  }

  /** Lists paginated retry-queue (or explicitly filtered FAILED) transactions for Admin Ops monitoring. */
  async listRetryQueue(query: ListRetryQueueQueryDTO): Promise<PaginatedRetryQueueResult> {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const skip = (page - 1) * limit;
    const targetStatus = query.status ?? 'RETRY_QUEUE';

    const qb = AppDataSource.getRepository(TransactionLogEntity)
      .createQueryBuilder('t')
      .leftJoinAndSelect('t.mandate', 'm')
      .leftJoinAndSelect('m.biller', 'b')
      .leftJoinAndSelect('m.account', 'a')
      .leftJoinAndSelect('m.user', 'u')
      .where('t.status = :status', { status: targetStatus });

    if (query.reason === 'OTHER') {
      const known = Object.values(FAILURE_GROUP_CODES).flat();
      qb.andWhere('(t.responseCode IS NULL OR t.responseCode NOT IN (:...known))', { known });
    } else if (query.reason) {
      qb.andWhere('t.responseCode IN (:...codes)', { codes: [...FAILURE_GROUP_CODES[query.reason]] });
    }
    if (query.billerId) {
      qb.andWhere('m.billerId = :billerId', { billerId: query.billerId });
    }
    if (query.search) {
      qb.andWhere(
        '(TO_CHAR(t.transactionId) LIKE :search OR LOWER(b.displayName) LIKE :search OR LOWER(u.fullName) LIKE :search OR a.accountNumber LIKE :search)',
        { search: `%${query.search.toLowerCase()}%` }
      );
    }

    qb.orderBy('t.executedAt', 'DESC')
      .addOrderBy('t.transactionId', 'DESC')
      .skip(skip)
      .take(limit);

    const [rows, total] = await qb.getManyAndCount();
    const data = await Promise.all(
      rows.map(async (row) => {
        const { mandate, biller, account } = await this.hydrateTransactionRelations(row);
        return toRetryQueueItemDTO(row, mandate, biller, account);
      })
    );

    return {
      data,
      meta: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  }

  /** Counts RETRY_QUEUE rows per failure group and biller for the ops tabs and incident banner. */
  async getRetryQueueSummary(): Promise<RetryQueueSummaryDTO> {
    // shortcut: aggregates in memory; switch to GROUP BY if the queue grows past a few thousand rows.
    const rows = await AppDataSource.getRepository(TransactionLogEntity)
      .createQueryBuilder('t')
      .leftJoinAndSelect('t.mandate', 'm')
      .leftJoinAndSelect('m.biller', 'b')
      .where('t.status = :status', { status: 'RETRY_QUEUE' })
      .getMany();

    const byGroup: Record<FailureGroup, number> = { TIMEOUT: 0, BALANCE: 0, REFERENCE: 0, OTHER: 0 };
    const billers = new Map<number, { billerId: number; billerName: string; count: number }>();
    const timeouts = new Map<number, { billerId: number; billerName: string; count: number; since: Date }>();

    for (const tx of rows) {
      const group = failureGroupOf(tx.responseCode);
      byGroup[group] += 1;
      const biller = tx.mandate?.biller;
      if (!biller) {
        continue;
      }
      const entry = billers.get(biller.billerId) ?? { billerId: biller.billerId, billerName: biller.displayName, count: 0 };
      entry.count += 1;
      billers.set(biller.billerId, entry);
      if (group === 'TIMEOUT') {
        const t = timeouts.get(biller.billerId) ?? { billerId: biller.billerId, billerName: biller.displayName, count: 0, since: tx.executedAt };
        t.count += 1;
        if (tx.executedAt < t.since) {
          t.since = tx.executedAt;
        }
        timeouts.set(biller.billerId, t);
      }
    }

    const top = [...timeouts.values()].sort((a, b) => b.count - a.count)[0];
    return {
      total: rows.length,
      byGroup,
      billers: [...billers.values()].sort((a, b) => b.count - a.count),
      topTimeout: top ? { ...top, since: toIsoString(top.since) } : null,
    };
  }

  /**
   * Builds an end-to-end customer audit trail (safe profile excluding passwordHash,
   * accounts, mandates with biometric verification evidence, and transaction history).
   */
  async getAuditTrail(query: AuditSearchQueryDTO): Promise<AuditTrailDTO> {
    const userRepo = AppDataSource.getRepository(UserEntity);
    const accountRepo = AppDataSource.getRepository(AccountEntity);
    const mandateRepo = AppDataSource.getRepository(SubscriptionMandateEntity);

    let customer: UserEntity | null = null;
    let matchedAccount: AccountEntity | null = null;

    if (query.accountNumber) {
      matchedAccount = await accountRepo.findOne({
        where: { accountNumber: query.accountNumber },
      });
      if (!matchedAccount) {
        throw new NotFoundError('NOT_FOUND', 'Account not found');
      }
    }

    if (query.cif) {
      customer = await userRepo.findOne({ where: { cifNumber: query.cif } });
      if (!customer) {
        throw new NotFoundError('NOT_FOUND', 'Customer not found');
      }
      if (matchedAccount && matchedAccount.userId !== customer.userId) {
        throw new NotFoundError('NOT_FOUND', 'Account does not belong to the specified CIF');
      }
    } else if (matchedAccount) {
      customer = await userRepo.findOne({ where: { userId: matchedAccount.userId } });
      if (!customer) {
        throw new NotFoundError('NOT_FOUND', 'Customer not found');
      }
    }

    if (!customer) {
      throw new NotFoundError('NOT_FOUND', 'Customer not found');
    }

    const [accounts, mandates, transactions] = await Promise.all([
      accountRepo.find({
        where: { userId: customer.userId },
        order: { accountId: 'ASC' },
      }),
      mandateRepo.find({
        where: { userId: customer.userId },
        relations: ['biller'],
        order: { mandateId: 'ASC' },
      }),
      AppDataSource.getRepository(TransactionLogEntity)
        .createQueryBuilder('t')
        .leftJoinAndSelect('t.mandate', 'm')
        .leftJoinAndSelect('m.biller', 'b')
        .leftJoinAndSelect('m.account', 'a')
        .where('m.userId = :userId', { userId: customer.userId })
        .orderBy('t.executedAt', 'DESC')
        .addOrderBy('t.transactionId', 'DESC')
        .getMany(),
    ]);

    const billerRepo = AppDataSource.getRepository(BillerEntity);
    const auditMandates = await Promise.all(
      mandates.map(async (m) => {
        const biller =
          m.biller ?? (await billerRepo.findOne({ where: { billerId: m.billerId } }));
        return toAuditMandateDTO(m, biller);
      })
    );

    const auditTransactions = await Promise.all(
      transactions.map((tx) => this.hydrateTransactionDTO(tx))
    );

    return {
      customer: toAuditCustomerDTO(customer),
      accounts: accounts.map(toAuditAccountDTO),
      mandates: auditMandates,
      transactions: auditTransactions,
    };
  }
}

export const transactionsService = new TransactionsService();
