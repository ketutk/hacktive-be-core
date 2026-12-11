import { AppDataSource } from '../../db/data-source';
import { BadRequestError } from '../../lib/errors';
import { Decimal, Money } from '../../lib/money';
import { UserEntity } from '../auth/auth.model';
import { BillerCategory, BillerEntity } from '../billers/billers.model';
import { SubscriptionMandateEntity } from '../subscriptions/subscriptions.model';
import { TransactionLogEntity } from '../transactions/transactions.model';
import {
  BillerAnalyticsDTO,
  BillerAnalyticsQueryDTO,
  BillerPerformanceDTO,
  CategoryPerformanceDTO,
  CsvExportResult,
  ExportFbiQueryDTO,
  FbiGranularity,
  FbiSeriesBucketDTO,
  FbiSummaryDTO,
  FbiSummaryQueryDTO,
  MandateKpisDTO,
} from './analytics.model';

export function getWibDateString(date: Date): string {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jakarta',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);

  const year = parts.find((p) => p.type === 'year')!.value;
  const month = parts.find((p) => p.type === 'month')!.value;
  const day = parts.find((p) => p.type === 'day')!.value;
  return `${year}-${month}-${day}`;
}

function getWibPeriodKey(date: Date | string, granularity: FbiGranularity): string {
  const d = date instanceof Date ? date : new Date(date);
  const wibDay = getWibDateString(d);
  return granularity === 'monthly' ? wibDay.slice(0, 7) : wibDay;
}

export function resolveWibDateRange(
  fromDate?: string,
  toDate?: string
): {
  fromDate: string;
  toDate: string;
  startUtc: Date;
  endUtc: Date;
} {
  const todayWib = getWibDateString(new Date());
  const firstOfMonthWib = `${todayWib.slice(0, 7)}-01`;

  const resolvedFrom = fromDate ?? firstOfMonthWib;
  const resolvedTo = toDate ?? todayWib;

  if (resolvedFrom > resolvedTo) {
    throw new BadRequestError(
      'INVALID_DATE_RANGE',
      'fromDate must be less than or equal to toDate'
    );
  }

  return {
    fromDate: resolvedFrom,
    toDate: resolvedTo,
    startUtc: new Date(`${resolvedFrom}T00:00:00.000+07:00`),
    endUtc: new Date(`${resolvedTo}T23:59:59.999+07:00`),
  };
}

/**
 * Neutralizes spreadsheet formula injection (=, +, -, @) and applies RFC-4180 CSV escaping.
 */
function formatCsvCell(raw: string | number | null | undefined): string {
  const text = raw === null || raw === undefined ? '' : String(raw);
  const safe = /^[=+\-@]/.test(text) ? `'${text}` : text;
  if (/[",\r\n]/.test(safe)) {
    return `"${safe.replace(/"/g, '""')}"`;
  }
  return safe;
}

function computeRatePercent(numerator: number, denominator: number): string {
  if (denominator <= 0) {
    return '0.00';
  }
  return Money.toFixed2(Money.div(Money.mul(numerator, 100), denominator));
}

/**
 * Provides read-only Fee-Based Income (FBI), biller ranking, mandate adoption KPI,
 * and RFC-4180 CSV export aggregations with strict WIB boundaries and decimal.js safety.
 */
export class AnalyticsService {
  /** Computes summary totals and daily/monthly WIB time series of settled SUCCESS debits. */
  async getFbiSummary(query: Partial<FbiSummaryQueryDTO> = {}): Promise<FbiSummaryDTO> {
    const granularity: FbiGranularity = query.granularity ?? 'daily';
    const { fromDate, toDate, startUtc, endUtc } = resolveWibDateRange(
      query.fromDate,
      query.toDate
    );

    const rows = await AppDataSource.getRepository(TransactionLogEntity)
      .createQueryBuilder('t')
      .where('t.executedAt >= :fromDate', { fromDate: startUtc })
      .andWhere('t.executedAt <= :toDate', { toDate: endUtc })
      .orderBy('t.executedAt', 'ASC')
      .addOrderBy('t.transactionId', 'ASC')
      .getMany();

    let successfulDebits = 0;
    let failedDebits = 0;
    let retryQueueDebits = 0;
    const totalVolumes: Decimal[] = [];
    const totalFees: Decimal[] = [];

    const buckets = new Map<
      string,
      { count: number; volumes: Decimal[]; fees: Decimal[] }
    >();

    for (const tx of rows) {
      if (tx.status === 'SUCCESS') {
        successfulDebits += 1;
        const amountDec = Money.from(tx.amount);
        const feeDec = Money.from(tx.feeAmount);
        totalVolumes.push(amountDec);
        totalFees.push(feeDec);

        const period = getWibPeriodKey(tx.executedAt, granularity);
        const bucket = buckets.get(period) ?? { count: 0, volumes: [], fees: [] };
        bucket.count += 1;
        bucket.volumes.push(amountDec);
        bucket.fees.push(feeDec);
        buckets.set(period, bucket);
      } else if (tx.status === 'FAILED') {
        failedDebits += 1;
      } else if (tx.status === 'RETRY_QUEUE') {
        retryQueueDebits += 1;
      }
    }

    const totalTransactions = rows.length;
    const series: FbiSeriesBucketDTO[] = Array.from(buckets.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([period, bucket]) => ({
        period,
        successfulDebits: bucket.count,
        volumeRupiah: Money.toFixed2(Money.sum(bucket.volumes)),
        feeBasedIncome: Money.toFixed2(Money.sum(bucket.fees)),
      }));

    return {
      fromDate,
      toDate,
      granularity,
      currency: 'IDR',
      summary: {
        totalTransactions,
        successfulDebits,
        failedDebits,
        retryQueueDebits,
        successRatePercent: computeRatePercent(successfulDebits, totalTransactions),
        totalVolumeRupiah: Money.toFixed2(Money.sum(totalVolumes)),
        totalFeeBasedIncome: Money.toFixed2(Money.sum(totalFees)),
      },
      series,
    };
  }

  /** Ranks billers and categories by settled FBI and volume within the WIB date range. */
  async getBillerAnalytics(query: BillerAnalyticsQueryDTO = {}): Promise<BillerAnalyticsDTO> {
    const { startUtc, endUtc } = resolveWibDateRange(query.fromDate, query.toDate);

    const [allBillers, allMandates, rangeTransactions] = await Promise.all([
      AppDataSource.getRepository(BillerEntity).find({
        order: { billerId: 'ASC' },
      }),
      AppDataSource.getRepository(SubscriptionMandateEntity).find(),
      AppDataSource.getRepository(TransactionLogEntity)
        .createQueryBuilder('t')
        .leftJoinAndSelect('t.mandate', 'm')
        .leftJoinAndSelect('m.biller', 'b')
        .where('t.executedAt >= :fromDate', { fromDate: startUtc })
        .andWhere('t.executedAt <= :toDate', { toDate: endUtc })
        .getMany(),
    ]);

    const filteredBillers = query.category
      ? allBillers.filter((b) => b.category === query.category)
      : allBillers;

    const billerIdSet = new Set(filteredBillers.map((b) => b.billerId));
    const mandateById = new Map<number, SubscriptionMandateEntity>();
    const activeMandatesByBiller = new Map<number, number>();

    for (const mandate of allMandates) {
      mandateById.set(mandate.mandateId, mandate);
      if (mandate.status === 'ACTIVE') {
        activeMandatesByBiller.set(
          mandate.billerId,
          (activeMandatesByBiller.get(mandate.billerId) ?? 0) + 1
        );
      }
    }

    const statsByBiller = new Map<
      number,
      {
        totalTransactions: number;
        successfulDebits: number;
        failedDebits: number;
        volumes: Decimal[];
        fees: Decimal[];
      }
    >();

    for (const b of filteredBillers) {
      statsByBiller.set(b.billerId, {
        totalTransactions: 0,
        successfulDebits: 0,
        failedDebits: 0,
        volumes: [],
        fees: [],
      });
    }

    for (const tx of rangeTransactions) {
      const mandate = tx.mandate ?? mandateById.get(tx.mandateId);
      const billerId = mandate?.biller?.billerId ?? mandate?.billerId;
      if (!billerId || !billerIdSet.has(billerId)) {
        continue;
      }

      const stat = statsByBiller.get(billerId)!;
      stat.totalTransactions += 1;

      if (tx.status === 'SUCCESS') {
        stat.successfulDebits += 1;
        stat.volumes.push(Money.from(tx.amount));
        stat.fees.push(Money.from(tx.feeAmount));
      } else if (tx.status === 'FAILED') {
        stat.failedDebits += 1;
      }
    }

    const byBiller: BillerPerformanceDTO[] = filteredBillers
      .map((biller) => {
        const stat = statsByBiller.get(biller.billerId)!;
        const volumeDec = Money.sum(stat.volumes);
        const fbiDec = Money.sum(stat.fees);

        return {
          billerId: biller.billerId,
          billerCode: biller.billerCode,
          displayName: biller.displayName,
          category: biller.category,
          activeMandatesCount: activeMandatesByBiller.get(biller.billerId) ?? 0,
          totalTransactions: stat.totalTransactions,
          successfulDebits: stat.successfulDebits,
          failedDebits: stat.failedDebits,
          successRatePercent: computeRatePercent(stat.successfulDebits, stat.totalTransactions),
          totalVolumeRupiah: Money.toFixed2(volumeDec),
          bniFeeBasedIncome: Money.toFixed2(fbiDec),
        };
      })
      .sort((a, b) => {
        const fbiCmp = Money.from(b.bniFeeBasedIncome).comparedTo(Money.from(a.bniFeeBasedIncome));
        if (fbiCmp !== 0) {
          return fbiCmp;
        }
        const volCmp = Money.from(b.totalVolumeRupiah).comparedTo(Money.from(a.totalVolumeRupiah));
        if (volCmp !== 0) {
          return volCmp;
        }
        return a.billerId - b.billerId;
      });

    const categoryMap = new Map<
      BillerCategory,
      { totalTransactions: number; volumes: Decimal[]; fees: Decimal[] }
    >();

    for (const row of byBiller) {
      const cat = categoryMap.get(row.category) ?? {
        totalTransactions: 0,
        volumes: [],
        fees: [],
      };
      cat.totalTransactions += row.totalTransactions;
      cat.volumes.push(Money.from(row.totalVolumeRupiah));
      cat.fees.push(Money.from(row.bniFeeBasedIncome));
      categoryMap.set(row.category, cat);
    }

    const byCategory: CategoryPerformanceDTO[] = Array.from(categoryMap.entries())
      .map(([category, cat]) => ({
        category,
        totalTransactions: cat.totalTransactions,
        totalVolumeRupiah: Money.toFixed2(Money.sum(cat.volumes)),
        bniFeeBasedIncome: Money.toFixed2(Money.sum(cat.fees)),
      }))
      .sort((a, b) => {
        const fbiCmp = Money.from(b.bniFeeBasedIncome).comparedTo(Money.from(a.bniFeeBasedIncome));
        if (fbiCmp !== 0) {
          return fbiCmp;
        }
        return a.category.localeCompare(b.category);
      });

    return {
      currency: 'IDR',
      byBiller,
      byCategory,
    };
  }

  /** Calculates active-customer mandate adoption (>3 mandates) and biometric compliance KPIs. */
  async getMandateKpis(): Promise<MandateKpisDTO> {
    const [users, mandates] = await Promise.all([
      AppDataSource.getRepository(UserEntity).find(),
      AppDataSource.getRepository(SubscriptionMandateEntity).find(),
    ]);

    const activeUserIds = new Set(
      users.filter((u) => u.status === 'ACTIVE').map((u) => u.userId)
    );
    const activeMandatesPerActiveUser = new Map<number, number>();

    let activeCount = 0;
    let pausedCount = 0;
    let terminatedCount = 0;
    let biometricVerifiedCount = 0;

    for (const mandate of mandates) {
      if (mandate.status === 'ACTIVE') {
        activeCount += 1;
        if (activeUserIds.has(mandate.userId)) {
          activeMandatesPerActiveUser.set(
            mandate.userId,
            (activeMandatesPerActiveUser.get(mandate.userId) ?? 0) + 1
          );
        }
      } else if (mandate.status === 'PAUSED') {
        pausedCount += 1;
      } else if (mandate.status === 'TERMINATED') {
        terminatedCount += 1;
      }

      if (mandate.isBiometricVerified) {
        biometricVerifiedCount += 1;
      }
    }

    let customersWithOver3Mandates = 0;
    for (const count of activeMandatesPerActiveUser.values()) {
      if (count > 3) {
        customersWithOver3Mandates += 1;
      }
    }

    const totalActiveCustomers = activeUserIds.size;

    return {
      totalActiveCustomers,
      customersWithOver3Mandates,
      over3MandatesAdoptionPercent: computeRatePercent(
        customersWithOver3Mandates,
        totalActiveCustomers
      ),
      mandatesByStatus: {
        active: activeCount,
        paused: pausedCount,
        terminated: terminatedCount,
      },
      biometricVerifiedPercent: computeRatePercent(biometricVerifiedCount, mandates.length),
    };
  }

  /** Builds an RFC-4180 CSV audit report with formula-injection neutralization and 2-decimal money. */
  async exportFbiCsv(query: Partial<ExportFbiQueryDTO> = {}): Promise<CsvExportResult> {
    const { fromDate, toDate, startUtc, endUtc } = resolveWibDateRange(
      query.fromDate,
      query.toDate
    );

    const [transactions, allMandates, allBillers] = await Promise.all([
      AppDataSource.getRepository(TransactionLogEntity)
        .createQueryBuilder('t')
        .leftJoinAndSelect('t.mandate', 'm')
        .leftJoinAndSelect('m.biller', 'b')
        .where('t.executedAt >= :fromDate', { fromDate: startUtc })
        .andWhere('t.executedAt <= :toDate', { toDate: endUtc })
        .orderBy('t.executedAt', 'ASC')
        .addOrderBy('t.transactionId', 'ASC')
        .getMany(),
      AppDataSource.getRepository(SubscriptionMandateEntity).find(),
      AppDataSource.getRepository(BillerEntity).find(),
    ]);

    const mandateById = new Map(allMandates.map((m) => [m.mandateId, m]));
    const billerById = new Map(allBillers.map((b) => [b.billerId, b]));

    const header =
      'transaction_id,executed_at,biller_code,biller_name,category,status,amount_idr,fee_amount_idr,total_debited_idr,idempotency_key';

    const lines = [header];
    for (const tx of transactions) {
      const mandate = tx.mandate ?? mandateById.get(tx.mandateId);
      const biller =
        mandate?.biller ?? (mandate ? billerById.get(mandate.billerId) : undefined);

      const executedAtIso =
        tx.executedAt instanceof Date
          ? tx.executedAt.toISOString()
          : new Date(tx.executedAt).toISOString();

      const rowCells = [
        formatCsvCell(tx.transactionId),
        formatCsvCell(executedAtIso),
        formatCsvCell(biller?.billerCode ?? ''),
        formatCsvCell(biller?.displayName ?? ''),
        formatCsvCell(biller?.category ?? ''),
        formatCsvCell(tx.status),
        formatCsvCell(Money.toFixed2(tx.amount)),
        formatCsvCell(Money.toFixed2(tx.feeAmount)),
        formatCsvCell(Money.toFixed2(tx.totalDebited)),
        formatCsvCell(tx.idempotencyKey),
      ];
      lines.push(rowCells.join(','));
    }

    return {
      filename: `subsync-fbi-report-${fromDate}_${toDate}.csv`,
      csvContent: `${lines.join('\r\n')}\r\n`,
    };
  }
}

export const analyticsService = new AnalyticsService();
