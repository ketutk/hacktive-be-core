import { AppDataSource } from '../../db/data-source';
import { directApiClient } from '../../lib/direct-api-client';
import {
  AppError,
  BadRequestError,
  ConflictError,
  NotFoundError,
  ServiceUnavailableError,
} from '../../lib/errors';
import { Money } from '../../lib/money';
import { PaginationMeta } from '../../lib/response';
import {
  AdminBillerDTO,
  AdminListBillersQueryDTO,
  BillerEntity,
  BillerStatus,
  BillInquiryResponseDTO,
  CreateBillerDTO,
  CustomerBillerDTO,
  CustomerListBillersQueryDTO,
  UpdateBillerDTO,
  UpdateBillerStatusDTO,
} from './billers.model';

function validateSafeRegex(pattern: string | null | undefined): void {
  if (pattern === null || pattern === undefined) {
    return;
  }

  // Reject classic ReDoS nested quantifier constructs (e.g., (a+)+, (.*)*)
  if (/\([^)]*[+*?][^)]*\)[+*{]/.test(pattern)) {
    throw new BadRequestError(
      'INVALID_REGEX_PATTERN',
      'Regex pattern contains unsafe nested quantifiers'
    );
  }

  try {
    // eslint-disable-next-line no-new
    new RegExp(pattern);
  } catch {
    throw new BadRequestError('INVALID_REGEX_PATTERN', 'Invalid regular expression pattern');
  }
}

function toCustomerBillerDTO(biller: BillerEntity): CustomerBillerDTO {
  const fixedAmount = Money.from(biller.fixedAmount);
  const bniFee = Money.from(biller.bniFee);
  const merchantFee = Money.from(biller.merchantFee);
  const totalEstimated = Money.add(fixedAmount, bniFee);

  return {
    billerId: biller.billerId,
    billerCode: biller.billerCode,
    displayName: biller.displayName,
    category: biller.category,
    billingNature: biller.billingNature,
    fixedAmount: Money.toFixed2(fixedAmount),
    bniFee: Money.toFixed2(bniFee),
    merchantFee: Money.toFixed2(merchantFee),
    totalEstimated: Money.toFixed2(totalEstimated),
    regexValidator: biller.regexValidator,
    logoUrl: biller.logoUrl,
    status: biller.status,
  };
}

function toIso(value: Date | string | null | undefined): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function toAdminBillerDTO(biller: BillerEntity): AdminBillerDTO {
  return {
    ...toCustomerBillerDTO(biller),
    endpointUrl: biller.endpointUrl,
    createdAt: toIso(biller.createdAt) ?? '',
    maintenanceReason: biller.maintenanceReason ?? null,
    maintenanceNote: biller.maintenanceNote ?? null,
    maintenanceAt: toIso(biller.maintenanceAt),
    reactivateAt: toIso(biller.reactivateAt),
  };
}

export class BillersService {
  async listCustomerBillers(
    query: CustomerListBillersQueryDTO
  ): Promise<{ items: CustomerBillerDTO[]; meta: PaginationMeta }> {
    const repo = AppDataSource.getRepository(BillerEntity);
    const qb = repo.createQueryBuilder('b');

    const targetStatus: BillerStatus = query.status ?? 'ACTIVE';
    qb.where('b.status = :status', { status: targetStatus });

    if (query.category) {
      qb.andWhere('b.category = :category', { category: query.category });
    }

    if (query.search && query.search.trim().length > 0) {
      qb.andWhere('(LOWER(b.displayName) LIKE :search OR LOWER(b.billerCode) LIKE :search)', {
        search: `%${query.search.trim().toLowerCase()}%`,
      });
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    qb.orderBy('b.billerId', 'ASC')
      .skip((page - 1) * limit)
      .take(limit);

    const [rows, total] = await qb.getManyAndCount();

    return {
      items: rows.map(toCustomerBillerDTO),
      meta: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  }

  async getCustomerBillerById(billerId: number): Promise<CustomerBillerDTO> {
    const repo = AppDataSource.getRepository(BillerEntity);
    const biller = await repo.findOne({ where: { billerId } });

    if (!biller || biller.status === 'INACTIVE') {
      throw new NotFoundError('BILLER_NOT_FOUND', 'Biller not found');
    }

    return toCustomerBillerDTO(biller);
  }

  async validateBillerForMandate(
    billerId: number,
    customerRefNumber: string
  ): Promise<BillerEntity> {
    const repo = AppDataSource.getRepository(BillerEntity);
    const biller = await repo.findOne({ where: { billerId } });

    if (!biller) {
      throw new NotFoundError('BILLER_NOT_FOUND', 'Biller not found');
    }

    if (biller.status === 'MAINTENANCE') {
      throw new ServiceUnavailableError(
        'BILLER_IN_MAINTENANCE',
        `${biller.displayName} is currently under maintenance`
      );
    }

    if (biller.status === 'INACTIVE') {
      throw new BadRequestError('BILLER_INACTIVE', `${biller.displayName} is inactive`);
    }

    if (biller.regexValidator) {
      const regex = new RegExp(biller.regexValidator);
      if (!regex.test(customerRefNumber)) {
        throw new BadRequestError(
          'INVALID_CUSTOMER_REF',
          'Customer reference number format is invalid for this biller'
        );
      }
    }

    return biller;
  }

  async inquiryBill(
    billerId: number,
    customerRefNumber: string
  ): Promise<BillInquiryResponseDTO> {
    const biller = await this.validateBillerForMandate(billerId, customerRefNumber);

    let principalAmount = Money.from(biller.fixedAmount);
    let customerName: string | undefined;

    if (biller.billingNature === 'DYNAMIC') {
      try {
        const directRes = await directApiClient.inquiryBill(biller.endpointUrl, {
          billerCode: biller.billerCode,
          customerRefNumber,
        });
        principalAmount = Money.from(directRes.amount);
        customerName = directRes.customerName;
      } catch (err) {
        if (err instanceof AppError) {
          throw err;
        }
        const errLike = err as { statusCode?: number; responseCode?: string };
        const status = errLike?.statusCode ?? Number(errLike?.responseCode || 503);
        if (status === 504 || status === 503) {
          throw new ServiceUnavailableError(
            'PARTNER_TIMEOUT',
            'Partner Direct API request timed out'
          );
        }
        if (status >= 400 && status < 500) {
          throw new BadRequestError(
            'PARTNER_INQUIRY_REJECTED',
            'Partner rejected bill inquiry for customer reference'
          );
        }
        throw new ServiceUnavailableError(
          'PARTNER_UNAVAILABLE',
          'Partner Direct API is temporarily unavailable'
        );
      }
    }

    const bniFee = Money.from(biller.bniFee);
    const totalPayable = Money.add(principalAmount, bniFee);

    return {
      billerId: biller.billerId,
      billerCode: biller.billerCode,
      customerRefNumber,
      billingNature: biller.billingNature,
      amount: Money.toFixed2(principalAmount),
      bniFee: Money.toFixed2(bniFee),
      totalPayable: Money.toFixed2(totalPayable),
      currency: 'IDR',
      ...(customerName ? { customerName } : {}),
    };
  }

  async listAdminBillers(
    query: AdminListBillersQueryDTO
  ): Promise<{ items: AdminBillerDTO[]; meta: PaginationMeta }> {
    const repo = AppDataSource.getRepository(BillerEntity);
    const qb = repo.createQueryBuilder('b');

    let hasWhere = false;
    if (query.status) {
      qb.where('b.status = :status', { status: query.status });
      hasWhere = true;
    }

    if (query.category) {
      if (hasWhere) {
        qb.andWhere('b.category = :category', { category: query.category });
      } else {
        qb.where('b.category = :category', { category: query.category });
        hasWhere = true;
      }
    }

    if (query.search && query.search.trim().length > 0) {
      const searchClause = '(LOWER(b.displayName) LIKE :search OR LOWER(b.billerCode) LIKE :search)';
      const searchParams = { search: `%${query.search.trim().toLowerCase()}%` };
      if (hasWhere) {
        qb.andWhere(searchClause, searchParams);
      } else {
        qb.where(searchClause, searchParams);
      }
    }

    const page = query.page ?? 1;
    const limit = query.limit ?? 20;

    qb.orderBy('b.billerId', 'ASC')
      .skip((page - 1) * limit)
      .take(limit);

    const [rows, total] = await qb.getManyAndCount();

    return {
      items: rows.map(toAdminBillerDTO),
      meta: {
        page,
        limit,
        total,
        totalPages: total === 0 ? 0 : Math.ceil(total / limit),
      },
    };
  }

  async createBiller(dto: CreateBillerDTO): Promise<AdminBillerDTO> {
    validateSafeRegex(dto.regexValidator);

    const repo = AppDataSource.getRepository(BillerEntity);
    const existing = await repo.findOne({ where: { billerCode: dto.billerCode } });
    if (existing) {
      throw new ConflictError('BILLER_CODE_EXISTS', `Biller code ${dto.billerCode} already exists`);
    }

    const rawFixed = Money.from(dto.fixedAmount ?? '0.00');
    const bniFee = Money.from(dto.bniFee ?? '0.00');
    const merchantFee = Money.from(dto.merchantFee ?? '0.00');

    if (!Money.isNonNegative(bniFee) || !Money.isNonNegative(merchantFee)) {
      throw new BadRequestError('INVALID_MONEY_VALUE', 'Fees must be non-negative');
    }

    let fixedAmount = rawFixed;
    if (dto.billingNature === 'FIXED') {
      if (!Money.gt(fixedAmount, 0)) {
        throw new BadRequestError(
          'FIXED_AMOUNT_REQUIRED',
          'fixedAmount must be greater than zero for FIXED billers'
        );
      }
    } else {
      fixedAmount = Money.from('0.00');
    }

    const saved = await repo.save(
      repo.create({
        billerCode: dto.billerCode,
        displayName: dto.displayName,
        category: dto.category,
        billingNature: dto.billingNature,
        fixedAmount,
        bniFee,
        merchantFee,
        regexValidator: dto.regexValidator ?? null,
        endpointUrl: dto.endpointUrl,
        logoUrl: dto.logoUrl ?? null,
        status: 'ACTIVE',
      })
    );

    return toAdminBillerDTO(saved);
  }

  async updateBiller(billerId: number, dto: UpdateBillerDTO): Promise<AdminBillerDTO> {
    if (dto.regexValidator !== undefined) {
      validateSafeRegex(dto.regexValidator);
    }

    const repo = AppDataSource.getRepository(BillerEntity);
    const existing = await repo.findOne({ where: { billerId } });
    if (!existing) {
      throw new NotFoundError('BILLER_NOT_FOUND', 'Biller not found');
    }

    if (dto.billerCode && dto.billerCode !== existing.billerCode) {
      const duplicate = await repo.findOne({ where: { billerCode: dto.billerCode } });
      if (duplicate && duplicate.billerId !== billerId) {
        throw new ConflictError(
          'BILLER_CODE_EXISTS',
          `Biller code ${dto.billerCode} already exists`
        );
      }
    }

    const nextNature = dto.billingNature ?? existing.billingNature;
    let nextFixedAmount =
      dto.fixedAmount !== undefined ? Money.from(dto.fixedAmount) : Money.from(existing.fixedAmount);

    if (nextNature === 'FIXED') {
      if (!Money.gt(nextFixedAmount, 0)) {
        throw new BadRequestError(
          'FIXED_AMOUNT_REQUIRED',
          'fixedAmount must be greater than zero for FIXED billers'
        );
      }
    } else {
      nextFixedAmount = Money.from('0.00');
    }

    const nextBniFee =
      dto.bniFee !== undefined ? Money.from(dto.bniFee) : Money.from(existing.bniFee);
    const nextMerchantFee =
      dto.merchantFee !== undefined
        ? Money.from(dto.merchantFee)
        : Money.from(existing.merchantFee);

    if (!Money.isNonNegative(nextBniFee) || !Money.isNonNegative(nextMerchantFee)) {
      throw new BadRequestError('INVALID_MONEY_VALUE', 'Fees must be non-negative');
    }

    existing.billerCode = dto.billerCode ?? existing.billerCode;
    existing.displayName = dto.displayName ?? existing.displayName;
    existing.category = dto.category ?? existing.category;
    existing.billingNature = nextNature;
    existing.fixedAmount = nextFixedAmount;
    existing.bniFee = nextBniFee;
    existing.merchantFee = nextMerchantFee;
    if (dto.regexValidator !== undefined) {
      existing.regexValidator = dto.regexValidator;
    }
    existing.endpointUrl = dto.endpointUrl ?? existing.endpointUrl;
    if (dto.logoUrl !== undefined) {
      existing.logoUrl = dto.logoUrl;
    }

    const updated = await repo.save(existing);
    return toAdminBillerDTO(updated);
  }

  async updateBillerStatus(billerId: number, dto: UpdateBillerStatusDTO): Promise<AdminBillerDTO> {
    const repo = AppDataSource.getRepository(BillerEntity);
    const existing = await repo.findOne({ where: { billerId } });
    if (!existing) {
      throw new NotFoundError('BILLER_NOT_FOUND', 'Biller not found');
    }

    const inMaintenance = dto.status === 'MAINTENANCE';
    existing.status = dto.status;
    // Maintenance context only lives while the biller is in MAINTENANCE.
    existing.maintenanceReason = inMaintenance ? dto.reason ?? existing.maintenanceReason : null;
    existing.maintenanceNote = inMaintenance ? dto.note ?? existing.maintenanceNote : null;
    existing.maintenanceAt = inMaintenance ? existing.maintenanceAt ?? new Date() : null;
    existing.reactivateAt = inMaintenance && dto.reactivateAt ? new Date(dto.reactivateAt) : null;
    const updated = await repo.save(existing);
    return toAdminBillerDTO(updated);
  }

  /**
   * Flips MAINTENANCE billers whose scheduled REACTIVATE_AT has passed back to ACTIVE.
   * Called by the per-minute cron; returns the reactivated biller codes.
   */
  async reactivateDueBillers(now: Date = new Date()): Promise<string[]> {
    const repo = AppDataSource.getRepository(BillerEntity);
    const due = await repo
      .createQueryBuilder('b')
      .where('b.status = :status', { status: 'MAINTENANCE' })
      .andWhere('b.reactivateAt IS NOT NULL')
      .andWhere('b.reactivateAt <= :now', { now })
      .getMany();

    for (const biller of due) {
      biller.status = 'ACTIVE';
      biller.maintenanceReason = null;
      biller.maintenanceNote = null;
      biller.maintenanceAt = null;
      biller.reactivateAt = null;
    }
    if (due.length > 0) {
      await repo.save(due);
    }
    return due.map((b) => b.billerCode);
  }

  async softDeleteBiller(billerId: number): Promise<AdminBillerDTO> {
    const repo = AppDataSource.getRepository(BillerEntity);
    const existing = await repo.findOne({ where: { billerId } });
    if (!existing) {
      throw new NotFoundError('BILLER_NOT_FOUND', 'Biller not found');
    }

    if (existing.status !== 'INACTIVE') {
      existing.status = 'INACTIVE';
      const updated = await repo.save(existing);
      return toAdminBillerDTO(updated);
    }

    return toAdminBillerDTO(existing);
  }
}
