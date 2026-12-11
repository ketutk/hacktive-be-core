import { AppDataSource } from '../../db/data-source';
import { BadRequestError, NotFoundError } from '../../lib/errors';
import { Decimal, Money } from '../../lib/money';
import { getWibDateString, resolveWibDateRange } from '../analytics/analytics.service';
import { BillerCategory, BillerEntity } from '../billers/billers.model';
import { SubscriptionMandateEntity } from '../subscriptions/subscriptions.model';
import { failureGroupOf, TransactionLogEntity } from '../transactions/transactions.model';
import {
  BillerHealth,
  BillerHealthDTO,
  IncidentDTO,
  OverviewDTO,
  OverviewQueryDTO,
  Settlement,
} from './dashboard.model';

const DAY_MS = 86_400_000;
const MIN_TREND_DAYS = 14;
const MAX_RANGE_DAYS = 366;
/** p95 above this is "Waspada" (matches the Figma incident chart: Normal ≤ 400 ms). */
export const LATENCY_THRESHOLD_MS = 400;

function rate(part: number, total: number): string {
  return total <= 0 ? '0.00' : Money.toFixed2(Money.div(Money.mul(part, 100), total));
}

function addDays(date: string, days: number): string {
  return new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY_MS).toISOString().slice(0, 10);
}

/** FNV-1a: stable per-biller numbers so the simulated latency profile is repeatable. */
function hash(text: string): number {
  let h = 2166136261;
  for (let i = 0; i < text.length; i++) {
    h ^= text.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function baseLatencyMs(code: string): number {
  const h = hash(code);
  // ~1 in 7 partners is naturally slow (above threshold) so "Waspada" shows up in demos.
  return h % 7 === 0 ? 430 + (h % 120) : 160 + (h % 220);
}

function jitter(): number {
  return 0.9 + Math.random() * 0.2;
}

function txBillerId(tx: TransactionLogEntity): number | undefined {
  return tx.mandate?.billerId;
}

/**
 * Operational dashboard for every admin role: batch overview, per-biller health
 * (simulated partner latency) and incident detail. Read-only.
 */
export class DashboardService {
  async getOverview(query: OverviewQueryDTO): Promise<OverviewDTO> {
    const today = getWibDateString(new Date());
    const { fromDate, toDate, startUtc, endUtc } = resolveWibDateRange(
      query.fromDate ?? today,
      query.toDate ?? today
    );
    if ((Date.parse(toDate) - Date.parse(fromDate)) / DAY_MS > MAX_RANGE_DAYS) {
      throw new BadRequestError('DATE_RANGE_TOO_LONG', `Date range must be at most ${MAX_RANGE_DAYS} days`);
    }

    const trendFrom = [fromDate, addDays(toDate, -(MIN_TREND_DAYS - 1))].sort()[0];
    const trendStartUtc = new Date(`${trendFrom}T00:00:00.000+07:00`);

    const [billers, rows] = await Promise.all([
      AppDataSource.getRepository(BillerEntity).find(),
      AppDataSource.getRepository(TransactionLogEntity)
        .createQueryBuilder('t')
        .leftJoinAndSelect('t.mandate', 'm')
        .where('t.executedAt >= :from', { from: trendStartUtc })
        .andWhere('t.executedAt <= :to', { to: endUtc })
        .getMany(),
    ]);
    const billerById = new Map(billers.map((b) => [b.billerId, b]));

    const trend = new Map<string, { success: number; failed: number }>();
    for (let d = trendFrom; d <= toDate; d = addDays(d, 1)) {
      trend.set(d, { success: 0, failed: 0 });
    }

    const kpi = { total: 0, success: 0, failed: 0, retry: 0, pending: 0 };
    const volumes: Decimal[] = [];
    const fees: Decimal[] = [];
    const categories = new Map<BillerCategory, number>();
    const perBiller = new Map<number, { total: number; success: number; failed: number; retry: number }>();

    for (const tx of rows) {
      const billerId = txBillerId(tx);
      const biller = billerId ? billerById.get(billerId) : undefined;
      if (!biller || (query.category && biller.category !== query.category)) {
        continue;
      }

      const day = trend.get(getWibDateString(tx.executedAt));
      if (day && tx.status === 'SUCCESS') day.success += 1;
      if (day && (tx.status === 'FAILED' || tx.status === 'RETRY_QUEUE')) day.failed += 1;

      if (tx.executedAt < startUtc) {
        continue;
      }
      kpi.total += 1;
      categories.set(biller.category, (categories.get(biller.category) ?? 0) + 1);
      const b = perBiller.get(biller.billerId) ?? { total: 0, success: 0, failed: 0, retry: 0 };
      b.total += 1;
      perBiller.set(biller.billerId, b);

      if (tx.status === 'SUCCESS') {
        kpi.success += 1;
        b.success += 1;
        volumes.push(Money.from(tx.amount));
        fees.push(Money.from(tx.feeAmount));
      } else if (tx.status === 'FAILED') {
        kpi.failed += 1;
        b.failed += 1;
      } else if (tx.status === 'RETRY_QUEUE') {
        kpi.retry += 1;
        b.retry += 1;
      } else {
        kpi.pending += 1;
      }
    }

    const topBillers = [...perBiller.entries()]
      .sort(([idA, a], [idB, b]) => b.total - a.total || idA - idB)
      .slice(0, 5)
      .map(([billerId, s]) => {
        const biller = billerById.get(billerId)!;
        return {
          billerId,
          billerCode: biller.billerCode,
          displayName: biller.displayName,
          category: biller.category,
          ...s,
          successRatePercent: rate(s.success, s.total),
        };
      });

    return {
      fromDate,
      toDate,
      category: query.category ?? null,
      kpi: {
        ...kpi,
        successRatePercent: rate(kpi.success, kpi.total),
        settledVolume: Money.toFixed2(Money.sum(volumes)),
        feeBasedIncome: Money.toFixed2(Money.sum(fees)),
      },
      trend: [...trend.entries()].map(([date, v]) => ({ date, ...v })),
      categories: [...categories.entries()]
        .map(([category, total]) => ({ category, total }))
        .sort((a, b) => b.total - a.total),
      topBillers,
    };
  }

  async getBillerHealth(): Promise<BillerHealthDTO[]> {
    return (await this.computeHealth()).map(({ dto }) => dto);
  }

  async getIncident(billerId: number): Promise<IncidentDTO> {
    const entry = (await this.computeHealth()).find((h) => h.dto.billerId === billerId);
    if (!entry) {
      throw new NotFoundError('BILLER_NOT_FOUND', 'Biller not found');
    }
    const { dto, biller } = entry;

    const queued = await AppDataSource.getRepository(TransactionLogEntity)
      .createQueryBuilder('t')
      .innerJoin('t.mandate', 'm')
      .where('t.status = :status', { status: 'RETRY_QUEUE' })
      .andWhere('m.billerId = :billerId', { billerId })
      .orderBy('t.executedAt', 'ASC')
      .getMany();

    const now = new Date();
    const today = getWibDateString(now);
    const dayStart = new Date(`${today}T05:00:00+07:00`) <= now
      ? new Date(`${today}T05:00:00+07:00`)
      : new Date(`${today}T00:00:00+07:00`);
    const base = baseLatencyMs(biller.billerCode);
    const since = dto.incidentSince ? new Date(dto.incidentSince) : null;
    const latency: IncidentDTO['latency'] = [];
    if (dto.latencyP95Ms !== null) {
      for (let t = dayStart.getTime(), i = 0; t < now.getTime(); t += 15 * 60_000, i++) {
        const wobble = 0.88 + (hash(`${biller.billerCode}:${i}`) % 25) / 100;
        let value = base * wobble;
        if (since && t >= since.getTime()) {
          // Timeout spike, then decay toward the current p95 (simulation).
          const minutes = (t - since.getTime()) / 60_000;
          value = minutes < 15 ? 8000 + (hash(`${biller.billerCode}:peak`) % 2500) : dto.latencyP95Ms + 6000 * Math.exp(-minutes / 40);
        }
        latency.push({ at: new Date(t).toISOString(), p95Ms: Math.round(value) });
      }
      latency.push({ at: now.toISOString(), p95Ms: dto.latencyP95Ms });
    }

    const events: IncidentDTO['events'] = [];
    if (since) {
      events.push({
        at: since.toISOString(),
        title: `${biller.displayName} mulai timeout`,
        detail: `Error rate ${dto.errorRatePercent}% · notifikasi dikirim ke ADMIN_OPS`,
        tone: 'danger',
      });
    }
    if (queued.length > 0) {
      events.push({
        at: queued[queued.length - 1].executedAt.toISOString(),
        title: `${queued.length} transaksi masuk RETRY_QUEUE`,
        detail: 'Idempotency key dipertahankan, retry tidak menyebabkan debet ganda',
        tone: 'warning',
      });
    }
    if (biller.maintenanceAt) {
      events.push({
        at: new Date(biller.maintenanceAt).toISOString(),
        title: 'Status diubah ke Maintenance',
        detail: biller.maintenanceReason ?? 'Penagihan ditahan sementara',
        tone: 'info',
      });
    }
    if (biller.reactivateAt) {
      events.push({
        at: new Date(biller.reactivateAt).toISOString(),
        title: 'Aktif kembali terjadwal',
        detail: 'Cron mengaktifkan biller otomatis pada waktu ini',
        tone: 'success',
      });
    }
    events.sort((a, b) => a.at.localeCompare(b.at));

    return {
      biller: {
        ...dto,
        endpointUrl: biller.endpointUrl,
        billingNature: biller.billingNature,
        maintenanceReason: biller.maintenanceReason,
        reactivateAt: biller.reactivateAt ? new Date(biller.reactivateAt).toISOString() : null,
      },
      thresholdMs: LATENCY_THRESHOLD_MS,
      latency,
      impact: {
        heldTransactions: queued.length,
        heldAmount: Money.toFixed2(Money.sum(queued.map((t) => Money.from(t.totalDebited)))),
        heldFee: Money.toFixed2(Money.sum(queued.map((t) => Money.from(t.feeAmount)))),
        activeMandates: dto.activeMandates,
      },
      events,
    };
  }

  private async computeHealth(): Promise<Array<{ dto: BillerHealthDTO; biller: BillerEntity }>> {
    const today = getWibDateString(new Date());
    const { startUtc: todayStart, endUtc } = resolveWibDateRange(today, today);
    const weekStart = new Date(todayStart.getTime() - 6 * DAY_MS);

    // shortcut: loads 7 days of rows into memory; move to GROUP BY queries past ~50k tx/week.
    const [billers, mandates, recent, queued] = await Promise.all([
      AppDataSource.getRepository(BillerEntity).find({ order: { billerId: 'ASC' } }),
      AppDataSource.getRepository(SubscriptionMandateEntity).find({
        select: { mandateId: true, billerId: true },
        where: { status: 'ACTIVE' },
      }),
      AppDataSource.getRepository(TransactionLogEntity)
        .createQueryBuilder('t')
        .leftJoinAndSelect('t.mandate', 'm')
        .where('t.executedAt >= :from', { from: weekStart })
        .andWhere('t.executedAt <= :to', { to: endUtc })
        .getMany(),
      AppDataSource.getRepository(TransactionLogEntity)
        .createQueryBuilder('t')
        .leftJoinAndSelect('t.mandate', 'm')
        .where('t.status = :status', { status: 'RETRY_QUEUE' })
        .getMany(),
    ]);

    const count = <T>(items: T[], key: (x: T) => number | undefined) => {
      const map = new Map<number, number>();
      for (const item of items) {
        const k = key(item);
        if (k !== undefined) map.set(k, (map.get(k) ?? 0) + 1);
      }
      return map;
    };
    const mandateCount = count(mandates, (m) => m.billerId);
    const queueCount = count(queued, txBillerId);

    type Agg = { total: number; success: number; failed: number; retry: number; timeouts: number; firstTimeout: Date | null; weekTotal: number; weekSuccess: number };
    const agg = new Map<number, Agg>();
    for (const tx of recent) {
      const id = txBillerId(tx);
      if (id === undefined) continue;
      const a = agg.get(id) ?? { total: 0, success: 0, failed: 0, retry: 0, timeouts: 0, firstTimeout: null, weekTotal: 0, weekSuccess: 0 };
      agg.set(id, a);
      a.weekTotal += 1;
      if (tx.status === 'SUCCESS') a.weekSuccess += 1;
      if (tx.executedAt < todayStart) continue;

      a.total += 1;
      if (tx.status === 'SUCCESS') a.success += 1;
      if (tx.status === 'FAILED') a.failed += 1;
      if (tx.status === 'RETRY_QUEUE') a.retry += 1;
      if ((tx.status === 'FAILED' || tx.status === 'RETRY_QUEUE') && failureGroupOf(tx.responseCode) === 'TIMEOUT') {
        a.timeouts += 1;
        if (!a.firstTimeout || tx.executedAt < a.firstTimeout) a.firstTimeout = tx.executedAt;
      }
    }

    return billers.map((biller) => {
      const a = agg.get(biller.billerId);
      const total = a?.total ?? 0;
      const bad = (a?.failed ?? 0) + (a?.retry ?? 0);
      const errorRate = total > 0 ? (bad / total) * 100 : 0;
      const live = biller.status === 'ACTIVE';
      const degraded = live && ((total >= 3 && errorRate >= 15) || (a?.timeouts ?? 0) >= 3);

      let latencyP95Ms: number | null = null;
      if (live) {
        const h = hash(biller.billerCode);
        latencyP95Ms = Math.round((degraded ? 1500 + (h % 600) : baseLatencyMs(biller.billerCode)) * jitter());
      }

      let health: BillerHealth;
      if (biller.status === 'MAINTENANCE') health = 'MAINTENANCE';
      else if (biller.status === 'INACTIVE') health = 'INACTIVE';
      else if (degraded) health = 'DEGRADED';
      else if ((latencyP95Ms ?? 0) > LATENCY_THRESHOLD_MS || errorRate >= 5) health = 'WASPADA';
      else health = 'NORMAL';

      const settlement: Settlement = !live ? 'DITUNDA' : degraded ? 'TERTUNDA' : 'NORMAL';

      let successRatePercent: string | null = null;
      if (total > 0) successRatePercent = rate(a!.success, total);
      else if ((a?.weekTotal ?? 0) > 0) successRatePercent = rate(a!.weekSuccess, a!.weekTotal);

      return {
        biller,
        dto: {
          billerId: biller.billerId,
          billerCode: biller.billerCode,
          displayName: biller.displayName,
          category: biller.category,
          status: biller.status,
          activeMandates: mandateCount.get(biller.billerId) ?? 0,
          todayTotal: total,
          todaySuccess: a?.success ?? 0,
          todayFailed: a?.failed ?? 0,
          todayRetry: a?.retry ?? 0,
          successRatePercent,
          errorRatePercent: Money.toFixed2(Money.from(errorRate.toFixed(2))),
          latencyP95Ms,
          health,
          settlement,
          retryQueue: queueCount.get(biller.billerId) ?? 0,
          incidentSince: degraded && a?.firstTimeout ? a.firstTimeout.toISOString() : null,
        },
      };
    });
  }
}

export const dashboardService = new DashboardService();
