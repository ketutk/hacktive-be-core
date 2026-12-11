import {
  Column,
  CreateDateColumn,
  Entity,
  JoinColumn,
  ManyToOne,
  PrimaryGeneratedColumn,
} from 'typeorm';
import { z } from 'zod';
import { Decimal } from '../../lib/money';
import { decimalTransformer } from '../../lib/oracle-transformers';
import { PaginationMeta } from '../../lib/response';
import { AccountStatus } from '../accounts/accounts.model';
import { UserStatus } from '../auth/auth.model';
import { BillerCategory } from '../billers/billers.model';
import { MandateStatus, SubscriptionMandateEntity } from '../subscriptions/subscriptions.model';

export const TRANSACTION_STATUSES = ['PENDING', 'SUCCESS', 'FAILED', 'RETRY_QUEUE'] as const;
export type TransactionStatus = (typeof TRANSACTION_STATUSES)[number];

export const RETRY_QUEUE_FILTER_STATUSES = ['RETRY_QUEUE', 'FAILED'] as const;
export type RetryQueueFilterStatus = (typeof RETRY_QUEUE_FILTER_STATUSES)[number];

export const MAX_RETRY_COUNT = 3;

@Entity({ name: 'TRANSACTION_LOGS' })
export class TransactionLogEntity {
  @PrimaryGeneratedColumn({ name: 'TRANSACTION_ID', type: 'number' })
  transactionId!: number;

  @Column({ name: 'MANDATE_ID', type: 'number', precision: 10, scale: 0 })
  mandateId!: number;

  @Column({
    name: 'AMOUNT',
    type: 'number',
    precision: 15,
    scale: 2,
    transformer: decimalTransformer,
  })
  amount!: Decimal;

  @Column({
    name: 'FEE_AMOUNT',
    type: 'number',
    precision: 8,
    scale: 2,
    default: 0,
    transformer: decimalTransformer,
  })
  feeAmount!: Decimal;

  @Column({
    name: 'TOTAL_DEBITED',
    type: 'number',
    precision: 15,
    scale: 2,
    transformer: decimalTransformer,
  })
  totalDebited!: Decimal;

  @Column({ name: 'STATUS', type: 'varchar2', length: 20, default: 'PENDING' })
  status!: TransactionStatus;

  @Column({ name: 'RESPONSE_CODE', type: 'varchar2', length: 10, nullable: true })
  responseCode!: string | null;

  @Column({ name: 'FAILURE_REASON', type: 'varchar2', length: 255, nullable: true })
  failureReason!: string | null;

  @Column({ name: 'RETRY_COUNT', type: 'number', precision: 2, scale: 0, default: 0 })
  retryCount!: number;

  @Column({ name: 'IDEMPOTENCY_KEY', type: 'varchar2', length: 64, unique: true })
  idempotencyKey!: string;

  @CreateDateColumn({ name: 'EXECUTED_AT', type: 'timestamp' })
  executedAt!: Date;

  @ManyToOne(() => SubscriptionMandateEntity)
  @JoinColumn({ name: 'MANDATE_ID', referencedColumnName: 'mandateId' })
  mandate?: SubscriptionMandateEntity;
}

// =============================================================================
// Zod Request Validation Schemas & DTOs
// =============================================================================

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

/** Parses a date or datetime query lower bound, treating YYYY-MM-DD as WIB (+07:00) start-of-day. */
export function parseFromDateBoundary(raw: string): Date {
  return DATE_ONLY_REGEX.test(raw) ? new Date(`${raw}T00:00:00.000+07:00`) : new Date(raw);
}

/** Parses a date or datetime query upper bound, treating YYYY-MM-DD as WIB (+07:00) end-of-day. */
export function parseToDateBoundary(raw: string): Date {
  return DATE_ONLY_REGEX.test(raw) ? new Date(`${raw}T23:59:59.999+07:00`) : new Date(raw);
}

const dateQueryStringSchema = z
  .string()
  .trim()
  .min(1)
  .refine((val) => !Number.isNaN(Date.parse(val)), 'Must be a valid ISO date or datetime string');

export const transactionIdParamSchema = z.object({
  transactionId: z
    .string()
    .regex(/^[1-9]\d*$/, 'transactionId must be a positive integer')
    .transform(Number),
});

export const listCustomerTransactionsQuerySchema = z
  .object({
    page: z.coerce.number().int().min(1).default(1),
    limit: z.coerce.number().int().min(1).max(50).default(20),
    status: z.enum(TRANSACTION_STATUSES).optional(),
    mandateId: z.coerce.number().int().positive().optional(),
    fromDate: dateQueryStringSchema.optional(),
    toDate: dateQueryStringSchema.optional(),
  })
  .refine(
    (val) => {
      if (!val.fromDate || !val.toDate) {
        return true;
      }
      return (
        parseFromDateBoundary(val.fromDate).getTime() <= parseToDateBoundary(val.toDate).getTime()
      );
    },
    { message: 'fromDate must be less than or equal to toDate' }
  );

/** Failure groups shown as tabs in the ops Retry Queue, derived from RESPONSE_CODE. */
export const FAILURE_GROUP_CODES = {
  TIMEOUT: ['502', '503', '504'],
  BALANCE: ['402', '422'],
  REFERENCE: ['400', '404', '409'],
} as const;
export type FailureGroup = keyof typeof FAILURE_GROUP_CODES | 'OTHER';

export function failureGroupOf(responseCode: string | null | undefined): FailureGroup {
  for (const [group, codes] of Object.entries(FAILURE_GROUP_CODES)) {
    if (responseCode && (codes as readonly string[]).includes(responseCode)) {
      return group as FailureGroup;
    }
  }
  return 'OTHER';
}

export const listRetryQueueQuerySchema = z.object({
  page: z.coerce.number().int().min(1).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  status: z.enum(RETRY_QUEUE_FILTER_STATUSES).optional(),
  reason: z.enum(['TIMEOUT', 'BALANCE', 'REFERENCE', 'OTHER']).optional(),
  billerId: z.coerce.number().int().positive().optional(),
  search: z.string().trim().max(60).optional(),
});

export const auditSearchQuerySchema = z
  .object({
    cif: z.string().trim().min(1).max(30).optional(),
    accountNumber: z.string().trim().min(1).max(30).optional(),
  })
  .refine((val) => Boolean(val.cif || val.accountNumber), {
    message: 'Either cif or accountNumber query parameter is required',
  });

export type ListCustomerTransactionsQueryDTO = z.infer<
  typeof listCustomerTransactionsQuerySchema
>;
export type ListRetryQueueQueryDTO = z.infer<typeof listRetryQueueQuerySchema>;
export type AuditSearchQueryDTO = z.infer<typeof auditSearchQuerySchema>;

export interface TransactionDTO {
  transactionId: number;
  mandateId: number;
  accountId: number | null;
  accountNumber: string | null;
  billerId: number | null;
  billerCode: string | null;
  billerName: string | null;
  category: BillerCategory | null;
  customerRefNumber: string | null;
  amount: string;
  feeAmount: string;
  totalDebited: string;
  status: TransactionStatus;
  responseCode: string | null;
  failureReason: string | null;
  retryCount: number;
  idempotencyKey: string;
  executedAt: string;
}

export interface TransactionReceiptDTO extends TransactionDTO {
  accountType: string | null;
  currency: string | null;
  billingCycleDay: number | null;
}

export interface PaginatedTransactionsResult {
  data: TransactionDTO[];
  meta: PaginationMeta;
}

export interface RetryQueueItemDTO extends TransactionDTO {
  maxRetries: number;
  remainingRetries: number;
  customerName: string | null;
  failureGroup: FailureGroup;
}

export interface RetryQueueSummaryDTO {
  total: number;
  byGroup: Record<FailureGroup, number>;
  billers: Array<{ billerId: number; billerName: string; count: number }>;
  /** Biller with the most timeouts in the queue (drives the incident banner). */
  topTimeout: { billerId: number; billerName: string; count: number; since: string } | null;
}

export interface PaginatedRetryQueueResult {
  data: RetryQueueItemDTO[];
  meta: PaginationMeta;
}

export interface ExecuteMandateDebitInput {
  mandateId: number;
  idempotencyKey?: string;
}

export interface ProcessRetryQueueResultDTO {
  processedCount: number;
  succeededCount: number;
  requeuedCount: number;
  failedCount: number;
  items: TransactionDTO[];
}

export interface BatchSummaryCountsDTO {
  total: number;
  pending: number;
  success: number;
  failed: number;
  retryQueue: number;
}

export interface BatchSummaryDTO {
  businessDateWib: string;
  counts: BatchSummaryCountsDTO;
  totalVolumeSettled: string;
  totalBniFeeCollected: string;
  slaSuccessRatePercent: string;
}

export interface AuditCustomerDTO {
  userId: number;
  cifNumber: string;
  email: string;
  fullName: string;
  phoneNumber: string;
  status: UserStatus;
  createdAt: string;
}

export interface AuditAccountDTO {
  accountId: number;
  accountNumber: string;
  accountType: string;
  balance: string;
  currency: string;
  status: AccountStatus;
  createdAt: string;
}

export interface AuditMandateDTO {
  mandateId: number;
  accountId: number;
  billerId: number;
  billerCode: string | null;
  billerName: string | null;
  customerRefNumber: string;
  billingCycleDay: number;
  biometricToken: string;
  isBiometricVerified: boolean;
  status: MandateStatus;
  lastDetectedAmount: string;
  createdAt: string;
}

export interface AuditTrailDTO {
  customer: AuditCustomerDTO;
  accounts: AuditAccountDTO[];
  mandates: AuditMandateDTO[];
  transactions: TransactionDTO[];
}
