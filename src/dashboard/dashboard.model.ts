import { z } from 'zod';
import { analyticsDateSchema } from '../analytics/analytics.model';
import { BillerCategory, BillerStatus } from '../billers/billers.model';

export const overviewQuerySchema = z.object({
  fromDate: analyticsDateSchema.optional(),
  toDate: analyticsDateSchema.optional(),
  category: z.enum(['STREAMING', 'UTILITIES', 'SAAS', 'TELCO']).optional(),
});

export const incidentParamSchema = z.object({
  billerId: z.coerce.number().int().positive(),
});

export type OverviewQueryDTO = z.infer<typeof overviewQuerySchema>;

export interface OverviewDTO {
  fromDate: string;
  toDate: string;
  category: BillerCategory | null;
  kpi: {
    total: number;
    success: number;
    failed: number;
    retry: number;
    pending: number;
    successRatePercent: string;
    settledVolume: string;
    feeBasedIncome: string;
  };
  /** One point per WIB day; spans at least 14 days so the chart always has a trend. */
  trend: Array<{ date: string; success: number; failed: number }>;
  categories: Array<{ category: BillerCategory; total: number }>;
  topBillers: Array<{
    billerId: number;
    billerCode: string;
    displayName: string;
    category: BillerCategory;
    total: number;
    success: number;
    failed: number;
    retry: number;
    successRatePercent: string;
  }>;
}

export type BillerHealth = 'NORMAL' | 'WASPADA' | 'DEGRADED' | 'MAINTENANCE' | 'INACTIVE';
export type Settlement = 'NORMAL' | 'TERTUNDA' | 'DITUNDA';

export interface BillerHealthDTO {
  billerId: number;
  billerCode: string;
  displayName: string;
  category: BillerCategory;
  status: BillerStatus;
  activeMandates: number;
  todayTotal: number;
  todaySuccess: number;
  todayFailed: number;
  todayRetry: number;
  /** Today's rate, or the last 7 days when nothing ran today. Null when no data. */
  successRatePercent: string | null;
  errorRatePercent: string;
  /** Simulated p95 of the partner endpoint; changes on every poll. Null when not live. */
  latencyP95Ms: number | null;
  health: BillerHealth;
  settlement: Settlement;
  retryQueue: number;
  /** First timeout today, when the biller is degraded. */
  incidentSince: string | null;
}

export interface IncidentDTO {
  biller: BillerHealthDTO & {
    endpointUrl: string;
    billingNature: string;
    maintenanceReason: string | null;
    reactivateAt: string | null;
  };
  thresholdMs: number;
  latency: Array<{ at: string; p95Ms: number }>;
  impact: {
    heldTransactions: number;
    heldAmount: string;
    heldFee: string;
    activeMandates: number;
  };
  events: Array<{ at: string; title: string; detail: string; tone: 'danger' | 'warning' | 'info' | 'success' }>;
}
