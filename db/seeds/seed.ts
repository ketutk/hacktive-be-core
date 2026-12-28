import bcrypt from 'bcryptjs';
import { In } from 'typeorm';
import { sha256 } from '../../lib/crypto';
import { getWibDateParts, shiftYearMonth } from '../../lib/formatters';
import { Money } from '../../lib/money';
import { logger } from '../../lib/logger';
import { closeDatabase, initializeDatabase } from '../data-source';
import {
  AccountEntity,
  AdminUserEntity,
  BillerEntity,
  ManualReminderEntity,
  NotificationEntity,
  NotificationPreferenceEntity,
  RefreshTokenEntity,
  SubscriptionMandateEntity,
  TransactionLogEntity,
  UserBiometricEntity,
  UserDeviceTokenEntity,
  UserEntity,
} from '../entities';

function daysAgo(days: number): Date {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000);
}

function hoursAgo(hours: number): Date {
  return new Date(Date.now() - hours * 60 * 60 * 1000);
}

function wibDueDateString(yearMonth: string, billingDay: number): string {
  const [yearStr, monthStr] = yearMonth.split('-');
  const year = Number(yearStr);
  const monthNum = Number(monthStr);
  const lastDay = new Date(Date.UTC(year, monthNum, 0)).getUTCDate();
  const clampedDay = Math.min(billingDay, lastDay);
  return `${yearStr}-${monthStr}-${String(clampedDay).padStart(2, '0')}`;
}

function wibTimestamp(dateStr: string, timeWib: string): Date {
  return new Date(`${dateStr}T${timeWib}.000+07:00`);
}

function wibDueTimestamp(yearMonth: string, billingDay: number): Date {
  return wibTimestamp(wibDueDateString(yearMonth, billingDay), '05:15:00');
}

function clampedWibDueTimestamp(yearMonth: string, billingDay: number, now: Date): Date {
  const ts = wibDueTimestamp(yearMonth, billingDay);
  return ts.getTime() > now.getTime() ? now : ts;
}

function addDaysWib(
  year: number,
  month: number,
  day: number,
  offsetDays: number
): { yearMonth: string; day: number; dateStr: string } {
  const d = new Date(Date.UTC(year, month - 1, day + offsetDays));
  const y = String(d.getUTCFullYear());
  const m = String(d.getUTCMonth() + 1).padStart(2, '0');
  const dd = d.getUTCDate();
  return {
    yearMonth: `${y}-${m}`,
    day: dd,
    dateStr: `${y}-${m}-${String(dd).padStart(2, '0')}`,
  };
}

interface DynamicDemoDays {
  todayWib: string;
  currentMonthWib: string;
  ratnaPlnDay: number;
  ratnaPlnDueDate: string;
  netflixDay: number;
  netflixDueDate: string;
  spotifyDay: number;
  spotifyDueDate: string;
  dimasPlnDay: number;
  dimasPlnDueDate: string;
  youtubeDay: number;
  youtubeDueDate: string;
  indihomeDay: number;
}

/**
 * Computes chronologically consistent billing cycle days relative to the current WIB date:
 * - Past (same month, <= today): Ratna PLN (RETRY_QUEUE, today-3) & Dimas Netflix (FAILED, today-2), distinct whenever todayDay >= 2.
 * - Upcoming (> today): Spotify (+2), Dimas PLN (+3 -> H-3 reminder matches TODAY), YouTube (+5 -> price-hike alert).
 * - Paused: IndiHome (distinct day).
 */
function computeDynamicDemoDays(now: Date): DynamicDemoDays {
  const { year: yearStr, month: monthStr, day: dayStr } = getWibDateParts(now);
  const year = Number(yearStr);
  const month = Number(monthStr);
  const todayDay = Number(dayStr);
  const currentMonthWib = `${yearStr}-${monthStr}`;
  const todayWib = `${currentMonthWib}-${dayStr}`;

  const ratnaPlnDay = todayDay >= 4 ? todayDay - 3 : 1;
  const netflixDay = todayDay >= 4 ? todayDay - 2 : Math.min(todayDay, 2);
  const ratnaPlnDueDate = wibDueDateString(currentMonthWib, ratnaPlnDay);
  const netflixDueDate = wibDueDateString(currentMonthWib, netflixDay);

  const spotify = addDaysWib(year, month, todayDay, 2);
  const dimasPln = addDaysWib(year, month, todayDay, 3);
  const youtube = addDaysWib(year, month, todayDay, 5);

  const usedDays = new Set<number>([
    ratnaPlnDay,
    netflixDay,
    spotify.day,
    dimasPln.day,
    youtube.day,
  ]);
  const preferredIndihome = todayDay > 8 ? todayDay - 8 : 15;
  const indihomeDay =
    [preferredIndihome, 15, 10, 12, 14, 16, 18, 8].find((d) => !usedDays.has(d)) ?? 15;

  return {
    todayWib,
    currentMonthWib,
    ratnaPlnDay,
    ratnaPlnDueDate,
    netflixDay,
    netflixDueDate,
    spotifyDay: spotify.day,
    spotifyDueDate: spotify.dateStr,
    dimasPlnDay: dimasPln.day,
    dimasPlnDueDate: dimasPln.dateStr,
    youtubeDay: youtube.day,
    youtubeDueDate: youtube.dateStr,
    indihomeDay,
  };
}

function daysFromNow(days: number): Date {
  return new Date(Date.now() + days * 24 * 60 * 60 * 1000);
}

export async function runSeed(): Promise<void> {
  const dataSource = await initializeDatabase();
  const defaultPasswordHash = await bcrypt.hash('Password123!', 10);
  const now = new Date();
  const demoDays = computeDynamicDemoDays(now);

  await dataSource.transaction(async (manager) => {
    const userRepo = manager.getRepository(UserEntity);
    const adminRepo = manager.getRepository(AdminUserEntity);
    const bioRepo = manager.getRepository(UserBiometricEntity);
    const rtRepo = manager.getRepository(RefreshTokenEntity);
    const accountRepo = manager.getRepository(AccountEntity);
    const billerRepo = manager.getRepository(BillerEntity);
    const notifPrefRepo = manager.getRepository(NotificationPreferenceEntity);
    const notificationRepo = manager.getRepository(NotificationEntity);
    const deviceTokenRepo = manager.getRepository(UserDeviceTokenEntity);
    const mandateRepo = manager.getRepository(SubscriptionMandateEntity);
    const manualReminderRepo = manager.getRepository(ManualReminderEntity);
    const txRepo = manager.getRepository(TransactionLogEntity);

    // 1. Seed Customers (Dimas & Ratna)
    let dimas = await userRepo.findOne({ where: { email: 'dimas.aditya@gmail.com' } });
    if (!dimas) {
      dimas = await userRepo.save(
        userRepo.create({
          cifNumber: 'CIF991001',
          email: 'dimas.aditya@gmail.com',
          passwordHash: defaultPasswordHash,
          fullName: 'Dimas Aditya',
          phoneNumber: '081298765432',
          status: 'ACTIVE',
        })
      );
    }

    let ratna = await userRepo.findOne({ where: { email: 'ratna.sari@gmail.com' } });
    if (!ratna) {
      ratna = await userRepo.save(
        userRepo.create({
          cifNumber: 'CIF991002',
          email: 'ratna.sari@gmail.com',
          passwordHash: defaultPasswordHash,
          fullName: 'Ratna Sari',
          phoneNumber: '081387654321',
          status: 'ACTIVE',
        })
      );
    }

    // 2. Seed Admins (Budi & Sari)
    let budi = await adminRepo.findOne({ where: { username: 'budi.ops' } });
    if (!budi) {
      budi = await adminRepo.save(
        adminRepo.create({
          username: 'budi.ops',
          email: 'budi.ops@bni.co.id',
          passwordHash: defaultPasswordHash,
          fullName: 'Budi Hartanto',
          role: 'ADMIN_OPS',
          status: 'ACTIVE',
        })
      );
    }

    let sari = await adminRepo.findOne({ where: { username: 'sari.biz' } });
    if (!sari) {
      sari = await adminRepo.save(
        adminRepo.create({
          username: 'sari.biz',
          email: 'sari.biz@bni.co.id',
          passwordHash: defaultPasswordHash,
          fullName: 'Sari Kusuma',
          role: 'ADMIN_BIZ',
          status: 'ACTIVE',
        })
      );
    }

    // 3. Seed Device Biometrics
    const dimasBio = await bioRepo.findOne({
      where: { userId: dimas.userId, deviceId: 'device-ios-dimas-001' },
    });
    if (!dimasBio) {
      await bioRepo.save(
        bioRepo.create({
          userId: dimas.userId,
          deviceId: 'device-ios-dimas-001',
          publicKey: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA_MOCK_PUBKEY_DIMAS',
          isActive: true,
          lastUsedAt: new Date(),
        })
      );
    }

    const ratnaBio = await bioRepo.findOne({
      where: { userId: ratna.userId, deviceId: 'device-android-ratna-001' },
    });
    if (!ratnaBio) {
      await bioRepo.save(
        bioRepo.create({
          userId: ratna.userId,
          deviceId: 'device-android-ratna-001',
          publicKey: 'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEA_MOCK_PUBKEY_RATNA',
          isActive: true,
          lastUsedAt: new Date(),
        })
      );
    }

    // 4. Seed Sample Refresh Tokens (Exclusive Arc)
    const custRt = await rtRepo.findOne({ where: { tokenHash: 'sha256_mock_customer_rt_001' } });
    if (!custRt) {
      await rtRepo.save(
        rtRepo.create({
          userId: dimas.userId,
          adminId: null,
          tokenHash: 'sha256_mock_customer_rt_001',
          deviceInfo: 'wondr-iOS/17.4 (iPhone 15)',
          expiresAt: daysFromNow(7),
          isRevoked: false,
        })
      );
    }

    const adminRt = await rtRepo.findOne({ where: { tokenHash: 'sha256_mock_admin_rt_001' } });
    if (!adminRt) {
      await rtRepo.save(
        rtRepo.create({
          userId: null,
          adminId: budi.adminId,
          tokenHash: 'sha256_mock_admin_rt_001',
          deviceInfo: 'Chrome/130.0 (BNI Ops Portal)',
          expiresAt: daysFromNow(1),
          isRevoked: false,
        })
      );
    }

    // 5. Seed Accounts (restore initial demo balances on re-seed)
    let dimasAcc = await accountRepo.findOne({ where: { accountNumber: '0987654321' } });
    if (!dimasAcc) {
      dimasAcc = await accountRepo.save(
        accountRepo.create({
          userId: dimas.userId,
          accountNumber: '0987654321',
          accountType: 'BNI TAPLUS MUDA',
          balance: Money.from('8500000.00'),
          currency: 'IDR',
          status: 'ACTIVE',
        })
      );
    } else {
      dimasAcc.balance = Money.from('8500000.00');
      dimasAcc.status = 'ACTIVE';
      dimasAcc = await accountRepo.save(dimasAcc);
    }

    let dimasAcc2 = await accountRepo.findOne({ where: { accountNumber: '0987650012' } });
    if (!dimasAcc2) {
      dimasAcc2 = await accountRepo.save(
        accountRepo.create({
          userId: dimas.userId,
          accountNumber: '0987650012',
          accountType: 'BNI TAPLUS',
          balance: Money.from('4200000.00'),
          currency: 'IDR',
          status: 'ACTIVE',
        })
      );
    } else {
      dimasAcc2.balance = Money.from('4200000.00');
      dimasAcc2.status = 'ACTIVE';
      dimasAcc2 = await accountRepo.save(dimasAcc2);
    }

    let ratnaAcc = await accountRepo.findOne({ where: { accountNumber: '0123456789' } });
    if (!ratnaAcc) {
      ratnaAcc = await accountRepo.save(
        accountRepo.create({
          userId: ratna.userId,
          accountNumber: '0123456789',
          accountType: 'BNI TAPLUS BISNIS',
          balance: Money.from('18250000.00'),
          currency: 'IDR',
          status: 'ACTIVE',
        })
      );
    } else {
      ratnaAcc.balance = Money.from('18250000.00');
      ratnaAcc.status = 'ACTIVE';
      ratnaAcc = await accountRepo.save(ratnaAcc);
    }

    // 6. Seed Billers (with fixed valid PLN & Indihome regexes + SEED.md demo billers)
    const billerSeeds = [
      {
        billerCode: 'SPOTIFY_PREM',
        displayName: 'Spotify Premium',
        category: 'STREAMING' as const,
        billingNature: 'FIXED' as const,
        fixedAmount: Money.from('54990.00'),
        bniFee: Money.from('1500.00'),
        merchantFee: Money.from('0.00'),
        regexValidator: '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$',
        endpointUrl: 'https://api.partner.mock/v1/spotify/charge',
        defaultBillingDay: demoDays.spotifyDay,
        status: 'ACTIVE' as const,
      },
      {
        billerCode: 'NETFLIX_STD',
        displayName: 'Netflix Standard',
        category: 'STREAMING' as const,
        billingNature: 'FIXED' as const,
        fixedAmount: Money.from('186000.00'),
        bniFee: Money.from('2000.00'),
        merchantFee: Money.from('0.00'),
        regexValidator: '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$',
        endpointUrl: 'https://api.partner.mock/v1/netflix/charge',
        defaultBillingDay: demoDays.netflixDay,
        status: 'ACTIVE' as const,
      },
      {
        billerCode: 'PLN_POST',
        displayName: 'PLN Pascabayar',
        category: 'UTILITIES' as const,
        billingNature: 'DYNAMIC' as const,
        fixedAmount: Money.from('0.00'),
        bniFee: Money.from('2500.00'),
        merchantFee: Money.from('1000.00'),
        regexValidator: '^[0-9]{11,12}$',
        endpointUrl: 'https://api.partner.mock/v1/pln/inquiry',
        defaultBillingDay: null,
        status: 'ACTIVE' as const,
      },
      {
        billerCode: 'TELKOM_INDI',
        displayName: 'Indihome Fiber',
        category: 'TELCO' as const,
        billingNature: 'DYNAMIC' as const,
        fixedAmount: Money.from('0.00'),
        bniFee: Money.from('2500.00'),
        merchantFee: Money.from('1500.00'),
        regexValidator: '^[0-9]{12}$',
        endpointUrl: 'https://api.partner.mock/v1/indihome/inquiry',
        defaultBillingDay: null,
        status: 'ACTIVE' as const,
      },
      {
        billerCode: 'YOUTUBE_PREM',
        displayName: 'YouTube Premium',
        category: 'STREAMING' as const,
        billingNature: 'FIXED' as const,
        fixedAmount: Money.from('71000.00'),
        bniFee: Money.from('1500.00'),
        merchantFee: Money.from('0.00'),
        regexValidator: '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$',
        endpointUrl: 'https://api.partner.mock/v1/youtube/charge',
        defaultBillingDay: demoDays.youtubeDay,
        status: 'ACTIVE' as const,
      },
      {
        billerCode: 'VIDIO_PLAT',
        displayName: 'Vidio Platinum',
        category: 'STREAMING' as const,
        billingNature: 'FIXED' as const,
        fixedAmount: Money.from('39000.00'),
        bniFee: Money.from('1500.00'),
        merchantFee: Money.from('0.00'),
        regexValidator: '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$',
        endpointUrl: 'https://api.partner.mock/v1/vidio/charge',
        defaultBillingDay: 5,
        status: 'MAINTENANCE' as const,
        maintenanceReason: 'Scheduled Partner Maintenance',
        maintenanceAt: new Date(),
      },
    ];

    const billerMap = new Map<string, BillerEntity>();
    for (const seed of billerSeeds) {
      let existing = await billerRepo.findOne({ where: { billerCode: seed.billerCode } });
      if (!existing) {
        existing = await billerRepo.save(billerRepo.create(seed));
      } else {
        existing.displayName = seed.displayName;
        existing.category = seed.category;
        existing.billingNature = seed.billingNature;
        existing.fixedAmount = seed.fixedAmount;
        existing.bniFee = seed.bniFee;
        existing.merchantFee = seed.merchantFee;
        existing.regexValidator = seed.regexValidator;
        existing.endpointUrl = seed.endpointUrl;
        existing.defaultBillingDay = seed.defaultBillingDay;
        existing.status = seed.status;
        existing.maintenanceReason =
          'maintenanceReason' in seed ? (seed.maintenanceReason ?? null) : null;
        existing.maintenanceNote = null;
        existing.maintenanceAt =
          'maintenanceAt' in seed ? (seed.maintenanceAt ?? null) : null;
        existing.reactivateAt = null;
        existing = await billerRepo.save(existing);
      }
      billerMap.set(seed.billerCode, existing);
    }

    const spotify = billerMap.get('SPOTIFY_PREM')!;
    const netflix = billerMap.get('NETFLIX_STD')!;
    const pln = billerMap.get('PLN_POST')!;
    const telkom = billerMap.get('TELKOM_INDI')!;
    const youtube = billerMap.get('YOUTUBE_PREM')!;

    // 7. Seed Notification Preferences (1:1 per customer; restore demo defaults on re-seed)
    let dimasPref = await notifPrefRepo.findOne({ where: { userId: dimas.userId } });
    if (!dimasPref) {
      await notifPrefRepo.save(
        notifPrefRepo.create({
          userId: dimas.userId,
          daysBefore: 3,
          isEnabled: true,
          alertOnPriceHike: true,
        })
      );
    } else {
      dimasPref.daysBefore = 3;
      dimasPref.isEnabled = true;
      dimasPref.alertOnPriceHike = true;
      await notifPrefRepo.save(dimasPref);
    }

    let ratnaPref = await notifPrefRepo.findOne({ where: { userId: ratna.userId } });
    if (!ratnaPref) {
      await notifPrefRepo.save(
        notifPrefRepo.create({
          userId: ratna.userId,
          daysBefore: 2,
          isEnabled: true,
          alertOnPriceHike: true,
        })
      );
    } else {
      ratnaPref.daysBefore = 2;
      ratnaPref.isEnabled = true;
      ratnaPref.alertOnPriceHike = true;
      await notifPrefRepo.save(ratnaPref);
    }

    // 7b. Seed Customer Expo Device Push Tokens (iOS & Android)
    const dimasToken = await deviceTokenRepo.findOne({
      where: { expoPushToken: 'ExponentPushToken[mockDimasIosToken0001]' },
    });
    if (!dimasToken) {
      await deviceTokenRepo.save(
        deviceTokenRepo.create({
          userId: dimas.userId,
          deviceId: 'device-ios-dimas-001',
          expoPushToken: 'ExponentPushToken[mockDimasIosToken0001]',
          platform: 'IOS',
          deviceName: 'iPhone 15',
          isActive: true,
          lastUsedAt: new Date(),
        })
      );
    }

    const ratnaToken = await deviceTokenRepo.findOne({
      where: { expoPushToken: 'ExponentPushToken[mockRatnaAndroidToken0002]' },
    });
    if (!ratnaToken) {
      await deviceTokenRepo.save(
        deviceTokenRepo.create({
          userId: ratna.userId,
          deviceId: 'device-android-ratna-001',
          expoPushToken: 'ExponentPushToken[mockRatnaAndroidToken0002]',
          platform: 'ANDROID',
          deviceName: 'Samsung Galaxy S24',
          isActive: true,
          lastUsedAt: new Date(),
        })
      );
    }

    // 8. Seed Subscription Mandates (dynamic WIB dates & exact demo states on re-seed)
    let mSpotify = await mandateRepo.findOne({
      where: {
        userId: dimas.userId,
        billerId: spotify.billerId,
        customerRefNumber: 'dimas.aditya@gmail.com',
      },
    });
    if (!mSpotify) {
      mSpotify = await mandateRepo.save(
        mandateRepo.create({
          userId: dimas.userId,
          accountId: dimasAcc.accountId,
          billerId: spotify.billerId,
          customerRefNumber: 'dimas.aditya@gmail.com',
          billingCycleDay: demoDays.spotifyDay,
          biometricToken: 'BIO-TOK-987123-XF9',
          isBiometricVerified: true,
          status: 'ACTIVE',
          lastDetectedAmount: Money.from('54990.00'),
        })
      );
    } else {
      mSpotify.accountId = dimasAcc.accountId;
      mSpotify.billingCycleDay = demoDays.spotifyDay;
      mSpotify.isBiometricVerified = true;
      mSpotify.status = 'ACTIVE';
      mSpotify.lastDetectedAmount = Money.from('54990.00');
      mSpotify.priceHikeAmount = null;
      mSpotify.priceHikeDetectedAt = null;
      mSpotify.priceHikeAckAt = null;
      mSpotify = await mandateRepo.save(mSpotify);
    }

    let mNetflix = await mandateRepo.findOne({
      where: {
        userId: dimas.userId,
        billerId: netflix.billerId,
        customerRefNumber: 'dimas.aditya@gmail.com',
      },
    });
    if (!mNetflix) {
      mNetflix = await mandateRepo.save(
        mandateRepo.create({
          userId: dimas.userId,
          accountId: dimasAcc.accountId,
          billerId: netflix.billerId,
          customerRefNumber: 'dimas.aditya@gmail.com',
          billingCycleDay: demoDays.netflixDay,
          biometricToken: 'BIO-TOK-456789-QA2',
          isBiometricVerified: true,
          status: 'ACTIVE',
          lastDetectedAmount: Money.from('186000.00'),
        })
      );
    } else {
      mNetflix.accountId = dimasAcc.accountId;
      mNetflix.billingCycleDay = demoDays.netflixDay;
      mNetflix.isBiometricVerified = true;
      mNetflix.status = 'ACTIVE';
      mNetflix.lastDetectedAmount = Money.from('186000.00');
      mNetflix.priceHikeAmount = null;
      mNetflix.priceHikeDetectedAt = null;
      mNetflix.priceHikeAckAt = null;
      mNetflix = await mandateRepo.save(mNetflix);
    }

    let mPln = await mandateRepo.findOne({
      where: {
        userId: ratna.userId,
        billerId: pln.billerId,
        customerRefNumber: '512345678901',
      },
    });
    if (!mPln) {
      mPln = await mandateRepo.save(
        mandateRepo.create({
          userId: ratna.userId,
          accountId: ratnaAcc.accountId,
          billerId: pln.billerId,
          customerRefNumber: '512345678901',
          billingCycleDay: demoDays.ratnaPlnDay,
          biometricToken: 'BIO-TOK-112233-MM1',
          isBiometricVerified: true,
          status: 'ACTIVE',
          lastDetectedAmount: Money.from('1850000.00'),
        })
      );
    } else {
      mPln.accountId = ratnaAcc.accountId;
      mPln.billingCycleDay = demoDays.ratnaPlnDay;
      mPln.isBiometricVerified = true;
      mPln.status = 'ACTIVE';
      mPln.lastDetectedAmount = Money.from('1850000.00');
      mPln.priceHikeAmount = null;
      mPln.priceHikeDetectedAt = null;
      mPln.priceHikeAckAt = null;
      mPln = await mandateRepo.save(mPln);
    }

    // Additional demo mandates (Dimas total = 5 > 4 per user request; Ratna +1 PAUSED)
    let mYoutube = await mandateRepo.findOne({
      where: {
        userId: dimas.userId,
        billerId: youtube.billerId,
        customerRefNumber: 'dimas.aditya@gmail.com',
      },
    });
    if (!mYoutube) {
      mYoutube = await mandateRepo.save(
        mandateRepo.create({
          userId: dimas.userId,
          accountId: dimasAcc.accountId,
          billerId: youtube.billerId,
          customerRefNumber: 'dimas.aditya@gmail.com',
          billingCycleDay: demoDays.youtubeDay,
          biometricToken: sha256('seed-bio-dimas-youtube'),
          isBiometricVerified: true,
          status: 'ACTIVE',
          lastDetectedAmount: Money.from('59000.00'),
          priceHikeAmount: Money.from('71000.00'),
          priceHikeDetectedAt: hoursAgo(3),
          priceHikeAckAt: null,
        })
      );
    } else {
      // Pulihkan kondisi demo kenaikan tarif setiap kali seed dijalankan (#21).
      mYoutube.accountId = dimasAcc.accountId;
      mYoutube.billingCycleDay = demoDays.youtubeDay;
      mYoutube.isBiometricVerified = true;
      mYoutube.status = 'ACTIVE';
      mYoutube.lastDetectedAmount = Money.from('59000.00');
      mYoutube.priceHikeAmount = Money.from('71000.00');
      mYoutube.priceHikeDetectedAt = hoursAgo(3);
      mYoutube.priceHikeAckAt = null;
      mYoutube = await mandateRepo.save(mYoutube);
    }

    let mDimasIndi = await mandateRepo.findOne({
      where: {
        userId: dimas.userId,
        billerId: telkom.billerId,
        customerRefNumber: '112233445599',
      },
    });
    if (!mDimasIndi) {
      mDimasIndi = await mandateRepo.save(
        mandateRepo.create({
          userId: dimas.userId,
          accountId: dimasAcc2.accountId,
          billerId: telkom.billerId,
          customerRefNumber: '112233445599',
          billingCycleDay: demoDays.indihomeDay,
          biometricToken: sha256('seed-bio-dimas-indihome'),
          isBiometricVerified: true,
          status: 'PAUSED',
          lastDetectedAmount: Money.from('425000.00'),
        })
      );
    } else {
      mDimasIndi.accountId = dimasAcc2.accountId;
      mDimasIndi.billingCycleDay = demoDays.indihomeDay;
      mDimasIndi.isBiometricVerified = true;
      mDimasIndi.status = 'PAUSED';
      mDimasIndi.lastDetectedAmount = Money.from('425000.00');
      mDimasIndi.priceHikeAmount = null;
      mDimasIndi.priceHikeDetectedAt = null;
      mDimasIndi.priceHikeAckAt = null;
      mDimasIndi = await mandateRepo.save(mDimasIndi);
    }

    let mDimasPln = await mandateRepo.findOne({
      where: {
        userId: dimas.userId,
        billerId: pln.billerId,
        customerRefNumber: '512345678990',
      },
    });
    if (!mDimasPln) {
      mDimasPln = await mandateRepo.save(
        mandateRepo.create({
          userId: dimas.userId,
          accountId: dimasAcc.accountId,
          billerId: pln.billerId,
          customerRefNumber: '512345678990',
          billingCycleDay: demoDays.dimasPlnDay,
          biometricToken: sha256('seed-bio-dimas-pln'),
          isBiometricVerified: true,
          status: 'ACTIVE',
          lastDetectedAmount: Money.from('650000.00'),
        })
      );
    } else {
      // Clear any price hike detected during a prior rehearsal (Act 3) so demo starts at Rp969.490.
      mDimasPln.accountId = dimasAcc.accountId;
      mDimasPln.billingCycleDay = demoDays.dimasPlnDay;
      mDimasPln.isBiometricVerified = true;
      mDimasPln.status = 'ACTIVE';
      mDimasPln.lastDetectedAmount = Money.from('650000.00');
      mDimasPln.priceHikeAmount = null;
      mDimasPln.priceHikeDetectedAt = null;
      mDimasPln.priceHikeAckAt = null;
      mDimasPln = await mandateRepo.save(mDimasPln);
    }

    let mRatnaIndi = await mandateRepo.findOne({
      where: {
        userId: ratna.userId,
        billerId: telkom.billerId,
        customerRefNumber: '112233445566',
      },
    });
    if (!mRatnaIndi) {
      mRatnaIndi = await mandateRepo.save(
        mandateRepo.create({
          userId: ratna.userId,
          accountId: ratnaAcc.accountId,
          billerId: telkom.billerId,
          customerRefNumber: '112233445566',
          billingCycleDay: demoDays.indihomeDay,
          biometricToken: sha256('seed-bio-ratna-indihome'),
          isBiometricVerified: true,
          status: 'PAUSED',
          lastDetectedAmount: Money.from('425000.00'),
        })
      );
    } else {
      mRatnaIndi.accountId = ratnaAcc.accountId;
      mRatnaIndi.billingCycleDay = demoDays.indihomeDay;
      mRatnaIndi.isBiometricVerified = true;
      mRatnaIndi.status = 'PAUSED';
      mRatnaIndi.lastDetectedAmount = Money.from('425000.00');
      mRatnaIndi.priceHikeAmount = null;
      mRatnaIndi.priceHikeDetectedAt = null;
      mRatnaIndi.priceHikeAckAt = null;
      mRatnaIndi = await mandateRepo.save(mRatnaIndi);
    }

    // Remove extra demo mandates & manual reminders created for Dimas/Ratna during prior rehearsals (e.g., Ratna Spotify in Act 6).
    const canonicalMandateIds = new Set<number>([
      mSpotify.mandateId,
      mNetflix.mandateId,
      mPln.mandateId,
      mYoutube.mandateId,
      mDimasIndi.mandateId,
      mDimasPln.mandateId,
      mRatnaIndi.mandateId,
    ]);
    const existingDemoMandates = await mandateRepo.find({
      where: { userId: In([dimas.userId, ratna.userId]) },
    });
    const extraDemoMandateIds = existingDemoMandates
      .filter((m) => !canonicalMandateIds.has(m.mandateId))
      .map((m) => m.mandateId);
    if (extraDemoMandateIds.length > 0) {
      await txRepo.delete({ mandateId: In(extraDemoMandateIds) });
      await mandateRepo.delete({ mandateId: In(extraDemoMandateIds) });
    }
    await manualReminderRepo.delete({ userId: In([dimas.userId, ratna.userId]) });

    // 9. Seed Sample Transaction Logs
    // Transaksi contoh lama (#23) dihapus: riwayat 6 bulan Spotify sudah dibuat saveHistoricalSuccess().
    await txRepo.delete({ idempotencyKey: 'seed-subsync-m1-2026-11' });

    // Relative 6-month history & current-month demo transactions (SEED.md §4)
    const currentMonthWib = demoDays.currentMonthWib;
    const canonicalTxKeys = new Set<string>();
    const saveHistoricalSuccess = async (
      mandate: SubscriptionMandateEntity,
      monthOffset: number,
      amountStr: string,
      feeStr: string,
      billingDay: number
    ) => {
      const ym = shiftYearMonth(currentMonthWib, monthOffset);
      const key = `seed-hist-m${mandate.mandateId}-${ym}`;
      canonicalTxKeys.add(key);
      const executedAt = wibDueTimestamp(ym, billingDay);
      const existingHist = await txRepo.findOne({ where: { idempotencyKey: key } });
      if (!existingHist) {
        await txRepo.save(
          txRepo.create({
            mandateId: mandate.mandateId,
            amount: Money.from(amountStr),
            feeAmount: Money.from(feeStr),
            totalDebited: Money.add(amountStr, feeStr),
            status: 'SUCCESS',
            responseCode: '200',
            failureReason: null,
            failureCode: null,
            retryCount: 0,
            idempotencyKey: key,
            executedAt,
          })
        );
      } else {
        existingHist.executedAt = executedAt;
        await txRepo.save(existingHist);
      }
    };

    for (let i = 6; i >= 1; i -= 1) {
      await saveHistoricalSuccess(mSpotify, -i, '54990.00', '1500.00', mSpotify.billingCycleDay);
      await saveHistoricalSuccess(mNetflix, -i, '186000.00', '2000.00', mNetflix.billingCycleDay);
      const plnHistAmount = `${1782000 + 11350 * (6 - i)}.00`;
      await saveHistoricalSuccess(mPln, -i, plnHistAmount, '2500.00', mPln.billingCycleDay);
    }

    for (let i = 3; i >= 1; i -= 1) {
      await saveHistoricalSuccess(mYoutube, -i, '59000.00', '1500.00', mYoutube.billingCycleDay);
    }

    // Kunci sama dengan buildMonthlyIdempotencyKey() di scheduler, supaya batch hari H
    // memakai baris ini dan tidak membuat debet kedua (#26, pola sama dengan Netflix #24).
    const plnRetryKey = `subsync-m${mPln.mandateId}-${currentMonthWib}`;
    canonicalTxKeys.add(plnRetryKey);
    const plnRetryExecutedAt = clampedWibDueTimestamp(currentMonthWib, mPln.billingCycleDay, now);

    // Bersihkan baris lama dari seed sebelumnya (kunci format lama).
    await txRepo.delete({ idempotencyKey: 'seed-subsync-m3-2026-11' });

    let plnRetryTx = await txRepo.findOne({ where: { idempotencyKey: plnRetryKey } });
    if (!plnRetryTx) {
      plnRetryTx = await txRepo.save(
        txRepo.create({
          mandateId: mPln.mandateId,
          amount: Money.from('1850000.00'),
          feeAmount: Money.from('2500.00'),
          totalDebited: Money.add('1850000.00', '2500.00'),
          status: 'RETRY_QUEUE',
          responseCode: '504',
          failureReason: 'Partner Direct API Gateway Timeout',
          failureCode: 'PARTNER_TIMEOUT',
          retryCount: 1,
          idempotencyKey: plnRetryKey,
          executedAt: plnRetryExecutedAt,
        })
      );
    } else {
      // Pulihkan kondisi demo bila sempat berubah saat gladi (sama seperti Netflix #24).
      plnRetryTx.status = 'RETRY_QUEUE';
      plnRetryTx.responseCode = '504';
      plnRetryTx.failureReason = 'Partner Direct API Gateway Timeout';
      plnRetryTx.failureCode = 'PARTNER_TIMEOUT';
      plnRetryTx.retryCount = 1;
      plnRetryTx.executedAt = plnRetryExecutedAt;
      plnRetryTx = await txRepo.save(plnRetryTx);
    }

    // Kunci sama dengan buildMonthlyIdempotencyKey() di scheduler, supaya batch hari H memakai baris ini (#24).
    const failedNetflixKey = `subsync-m${mNetflix.mandateId}-${currentMonthWib}`;
    canonicalTxKeys.add(failedNetflixKey);
    const failedNetflixExecutedAt = clampedWibDueTimestamp(
      currentMonthWib,
      mNetflix.billingCycleDay,
      now
    );

    // Bersihkan baris lama dari seed sebelumnya (kunci format lama).
    await txRepo.delete({ idempotencyKey: `seed-failed-m${mNetflix.mandateId}-${currentMonthWib}` });

    let failedNetflixTx = await txRepo.findOne({ where: { idempotencyKey: failedNetflixKey } });
    if (!failedNetflixTx) {
      failedNetflixTx = await txRepo.save(
        txRepo.create({
          mandateId: mNetflix.mandateId,
          amount: Money.from('186000.00'),
          feeAmount: Money.from('2000.00'),
          totalDebited: Money.add('186000.00', '2000.00'),
          status: 'FAILED',
          responseCode: '422',
          failureReason: 'Account balance is insufficient for this debit',
          failureCode: 'INSUFFICIENT_BALANCE',
          retryCount: 0,
          idempotencyKey: failedNetflixKey,
          executedAt: failedNetflixExecutedAt,
        })
      );
    } else {
      // Pulihkan kondisi demo gagal debet Netflix jika sebelumnya sempat berubah saat gladi.
      failedNetflixTx.status = 'FAILED';
      failedNetflixTx.responseCode = '422';
      failedNetflixTx.failureReason = 'Account balance is insufficient for this debit';
      failedNetflixTx.failureCode = 'INSUFFICIENT_BALANCE';
      failedNetflixTx.retryCount = 0;
      failedNetflixTx.executedAt = failedNetflixExecutedAt;
      failedNetflixTx = await txRepo.save(failedNetflixTx);
    }

    // Clean up any extra rehearsal transactions on Dimas/Ratna's seeded mandates (e.g. Spotify/PLN debits).
    const existingDemoTxs = await txRepo.find({
      where: { mandateId: In(Array.from(canonicalMandateIds)) },
    });
    const staleDemoTxIds = existingDemoTxs
      .filter((t) => !canonicalTxKeys.has(t.idempotencyKey))
      .map((t) => t.transactionId);
    if (staleDemoTxIds.length > 0) {
      await txRepo.delete({ transactionId: In(staleDemoTxIds) });
    }

    // 10. Seed General Notifications (Customer & Admin Inbox - Exclusive Arc)
    const netflixDueDateStr = demoDays.netflixDueDate;
    const spotifyDueDateStr = demoDays.spotifyDueDate;
    const youtubeDueDateStr = demoDays.youtubeDueDate;
    const plnDueDateStr = demoDays.ratnaPlnDueDate;

    const netflixReminderCreatedAt = new Date(
      wibTimestamp(netflixDueDateStr, '05:00:00').getTime() - 3 * 24 * 60 * 60 * 1000
    );
    const spotifyReminderCreatedAt = new Date(
      wibTimestamp(spotifyDueDateStr, '05:00:00').getTime() - 3 * 24 * 60 * 60 * 1000
    );
    const ratnaPlnReminderCreatedAt = new Date(
      wibTimestamp(plnDueDateStr, '05:00:00').getTime() - 2 * 24 * 60 * 60 * 1000
    );

    const existingCustM2Notif = await notificationRepo.findOne({
      where: { dedupKey: 'seed-ntf-cust-m2-2026-11' },
    });
    const custM2Title = 'Pengingat debet: Netflix Standard';
    const custM2Body =
      'Autodebet Netflix Standard dijalankan 3 hari lagi. Pastikan saldo cukup, ya.';
    const custM2Metadata = JSON.stringify({
      estimatedAmount: '186000.00',
      bniFee: '2000.00',
      totalEstimated: '188000.00',
      daysBefore: 3,
      actions: ['PAUSE_MANDATE', 'CANCEL_MANDATE'],
      billerName: 'Netflix Standard',
      dueDate: netflixDueDateStr,
    });
    if (!existingCustM2Notif) {
      await notificationRepo.save(
        notificationRepo.create({
          userId: dimas.userId,
          adminId: null,
          category: 'SUBSCRIPTION',
          eventType: 'MANDATE_REMINDER',
          title: custM2Title,
          body: custM2Body,
          referenceType: 'MANDATE',
          referenceId: String(mNetflix.mandateId),
          metadataJson: custM2Metadata,
          channel: 'BOTH',
          deliveryStatus: 'SENT',
          isRead: true,
          readAt: netflixReminderCreatedAt,
          createdAt: netflixReminderCreatedAt,
          dedupKey: 'seed-ntf-cust-m2-2026-11',
        })
      );
    } else {
      existingCustM2Notif.userId = dimas.userId;
      existingCustM2Notif.referenceType = 'MANDATE';
      existingCustM2Notif.referenceId = String(mNetflix.mandateId);
      existingCustM2Notif.title = custM2Title;
      existingCustM2Notif.body = custM2Body;
      existingCustM2Notif.metadataJson = custM2Metadata;
      existingCustM2Notif.isRead = true;
      existingCustM2Notif.readAt = netflixReminderCreatedAt;
      existingCustM2Notif.createdAt = netflixReminderCreatedAt;
      await notificationRepo.save(existingCustM2Notif);
    }

    const existingAdminRetryNotif = await notificationRepo.findOne({
      where: { dedupKey: 'seed-ntf-admin-tx2-2026-11' },
    });
    const adminRetryBody = `Transaction #${plnRetryTx.transactionId} for PLN Pascabayar timed out (504) and moved to RETRY_QUEUE.`;
    const adminRetryRefId = String(plnRetryTx.transactionId);
    if (!existingAdminRetryNotif) {
      await notificationRepo.save(
        notificationRepo.create({
          userId: null,
          adminId: budi.adminId,
          category: 'OPERATIONS',
          eventType: 'RETRY_QUEUE_ALERT',
          title: 'Direct API Timeout Queued for Retry',
          body: adminRetryBody,
          referenceType: 'TRANSACTION',
          referenceId: adminRetryRefId,
          metadataJson: JSON.stringify({
            responseCode: '504',
            billerCode: 'PLN_POST',
            retryCount: 1,
          }),
          channel: 'IN_APP',
          deliveryStatus: 'SENT',
          isRead: false,
          readAt: null,
          createdAt: plnRetryExecutedAt,
          dedupKey: 'seed-ntf-admin-tx2-2026-11',
        })
      );
    } else {
      existingAdminRetryNotif.body = adminRetryBody;
      existingAdminRetryNotif.referenceId = adminRetryRefId;
      existingAdminRetryNotif.isRead = false;
      existingAdminRetryNotif.readAt = null;
      existingAdminRetryNotif.createdAt = plnRetryExecutedAt;
      await notificationRepo.save(existingAdminRetryNotif);
    }

    // Demo Indonesian notifications (SEED.md §5, aligned chronologically with dynamic WIB dates)
    const lastMonthWib = shiftYearMonth(currentMonthWib, -1);
    const spotifyLastMonthTx = await txRepo.findOne({
      where: { idempotencyKey: `seed-hist-m${mSpotify.mandateId}-${lastMonthWib}` },
    });
    const spotifyLastSuccessAt = spotifyLastMonthTx?.executedAt ?? daysAgo(30);

    const demoNotifications = [
      {
        userId: dimas.userId,
        category: 'SUBSCRIPTION' as const,
        eventType: 'MANDATE_REMINDER',
        title: 'Pengingat debet: Spotify Premium',
        body: `Spotify Premium (Rp54.990) akan didebet tanggal ${mSpotify.billingCycleDay}. Saldo kamu mencukupi.`,
        referenceType: 'MANDATE',
        referenceId: String(mSpotify.mandateId),
        metadataJson: JSON.stringify({
          flags: { priceHikeDetected: false, balanceSufficient: true },
          estimatedAmount: '54990.00',
          bniFee: '1500.00',
          totalEstimated: '56490.00',
          daysBefore: 3,
          actions: ['PAUSE_MANDATE', 'CANCEL_MANDATE'],
          billerName: 'Spotify Premium',
          dueDate: spotifyDueDateStr,
        }),
        isRead: false,
        readAt: null,
        createdAt: spotifyReminderCreatedAt,
        dedupKey: 'seed-ntf-dimas-reminder-spotify',
      },
      {
        userId: dimas.userId,
        category: 'TRANSACTION' as const,
        eventType: 'DEBIT_SUCCESS',
        title: 'Debet berhasil: Spotify Premium',
        body: 'Spotify Premium Rp56.490 (termasuk biaya admin Rp1.500) berhasil didebet dari rekening BNI Taplus Muda •••4321.',
        referenceType: 'TRANSACTION',
        referenceId: String(spotifyLastMonthTx?.transactionId ?? mSpotify.mandateId),
        metadataJson: JSON.stringify({
          transactionId: spotifyLastMonthTx?.transactionId ?? null,
          mandateId: mSpotify.mandateId,
          billerCode: 'SPOTIFY_PREM',
          billerName: 'Spotify Premium',
          totalDebited: '56490.00',
          status: 'SUCCESS',
          responseCode: '200',
          failureCode: null,
        }),
        isRead: true,
        readAt: spotifyLastSuccessAt,
        createdAt: spotifyLastSuccessAt,
        dedupKey: 'seed-ntf-dimas-success-spotify',
      },
      {
        userId: dimas.userId,
        category: 'SUBSCRIPTION' as const,
        eventType: 'PRICE_HIKE_ALERT',
        title: 'Lonjakan tagihan: YouTube Premium',
        body: `Tarif YouTube Premium naik 20,34% (Rp59.000 → Rp71.000). Cek rincian sebelum tanggal ${mYoutube.billingCycleDay}.`,
        referenceType: 'MANDATE',
        referenceId: String(mYoutube.mandateId),
        metadataJson: JSON.stringify({
          flags: { priceHikeDetected: true, balanceSufficient: true },
          estimatedAmount: '71000.00',
          bniFee: '1500.00',
          totalEstimated: '72500.00',
          daysBefore: 3,
          actions: ['PAUSE_MANDATE', 'CANCEL_MANDATE'],
          billerName: 'YouTube Premium',
          dueDate: youtubeDueDateStr,
        }),
        isRead: false,
        readAt: null,
        createdAt: hoursAgo(3),
        dedupKey: 'seed-ntf-dimas-hike-youtube',
      },
      {
        userId: dimas.userId,
        category: 'TRANSACTION' as const,
        eventType: 'DEBIT_FAILED',
        title: 'Debet gagal: Netflix Standard',
        body: 'Saldo rekening tidak mencukupi sehingga debet dibatalkan.',
        referenceType: 'TRANSACTION',
        referenceId: String(failedNetflixTx.transactionId),
        metadataJson: JSON.stringify({
          transactionId: failedNetflixTx.transactionId,
          mandateId: mNetflix.mandateId,
          billerCode: 'NETFLIX_STD',
          billerName: 'Netflix Standard',
          totalDebited: '188000.00',
          status: 'FAILED',
          responseCode: '422',
          failureCode: 'INSUFFICIENT_BALANCE',
        }),
        isRead: false,
        readAt: null,
        createdAt: failedNetflixExecutedAt,
        dedupKey: 'seed-ntf-dimas-failed-netflix',
      },
      {
        userId: ratna.userId,
        category: 'SUBSCRIPTION' as const,
        eventType: 'MANDATE_REMINDER',
        title: 'Pengingat debet: PLN Pascabayar',
        body: `Tagihan PLN Pascabayar jatuh tempo tanggal ${mPln.billingCycleDay}. Saldo kamu mencukupi.`,
        referenceType: 'MANDATE',
        referenceId: String(mPln.mandateId),
        metadataJson: JSON.stringify({
          flags: { priceHikeDetected: false, balanceSufficient: true },
          estimatedAmount: '1850000.00',
          bniFee: '2500.00',
          totalEstimated: '1852500.00',
          daysBefore: 2,
          actions: ['PAUSE_MANDATE', 'CANCEL_MANDATE'],
          billerName: 'PLN Pascabayar',
          dueDate: plnDueDateStr,
        }),
        isRead: true,
        readAt: ratnaPlnReminderCreatedAt,
        createdAt: ratnaPlnReminderCreatedAt,
        dedupKey: 'seed-ntf-ratna-reminder-pln',
      },
      {
        userId: ratna.userId,
        category: 'TRANSACTION' as const,
        eventType: 'DEBIT_FAILED',
        title: 'Pembayaran PLN tertunda',
        body: 'Penagihan PLN Pascabayar gagal karena gangguan mitra dan akan dicoba ulang.',
        referenceType: 'TRANSACTION',
        referenceId: String(plnRetryTx.transactionId),
        metadataJson: JSON.stringify({
          transactionId: plnRetryTx.transactionId,
          mandateId: mPln.mandateId,
          billerCode: 'PLN_POST',
          billerName: 'PLN Pascabayar',
          totalDebited: '1852500.00',
          status: 'RETRY_QUEUE',
          responseCode: '504',
          failureCode: 'PARTNER_TIMEOUT',
        }),
        isRead: false,
        readAt: null,
        createdAt: plnRetryExecutedAt,
        dedupKey: 'seed-ntf-ratna-retry-pln',
      },
    ];

    // Always sync referenceId, copy, metadata, and read state for ALL demo notifications on re-seed
    // so tapping any notification (e.g. YouTube price hike) never hits 404 after mandate/tx re-creation.
    for (const ntf of demoNotifications) {
      const existingNtf = await notificationRepo.findOne({ where: { dedupKey: ntf.dedupKey } });
      if (!existingNtf) {
        await notificationRepo.save(
          notificationRepo.create({
            ...ntf,
            adminId: null,
            channel: 'IN_APP',
            deliveryStatus: 'SENT',
          })
        );
      } else {
        existingNtf.userId = ntf.userId;
        existingNtf.category = ntf.category;
        existingNtf.eventType = ntf.eventType;
        existingNtf.title = ntf.title;
        existingNtf.body = ntf.body;
        existingNtf.referenceType = ntf.referenceType;
        existingNtf.referenceId = ntf.referenceId;
        existingNtf.metadataJson = ntf.metadataJson;
        existingNtf.isRead = ntf.isRead;
        existingNtf.readAt = ntf.readAt;
        existingNtf.createdAt = ntf.createdAt;
        await notificationRepo.save(existingNtf);
      }
    }

    // Remove stale rehearsal notifications (e.g. reminder:m{mDimasPln}:YYYY-MM-17 or old DEBIT_SUCCESS alerts)
    // so Act 3 run-reminders and Act 4/5 alerts always fire cleanly on subsequent demos.
    const canonicalDemoNotifKeys = new Set<string>([
      'seed-ntf-cust-m2-2026-11',
      ...demoNotifications.map((n) => n.dedupKey),
    ]);
    const existingDemoNotifs = await notificationRepo.find({
      where: { userId: In([dimas.userId, ratna.userId]) },
    });
    const staleDemoNotifIds = existingDemoNotifs
      .filter((n) => !n.dedupKey || !canonicalDemoNotifKeys.has(n.dedupKey))
      .map((n) => n.notificationId);
    if (staleDemoNotifIds.length > 0) {
      await notificationRepo.delete({ notificationId: In(staleDemoNotifIds) });
    }
  });

  logger.info('Database seed completed idempotently', {
    todayWib: demoDays.todayWib,
    schedule: {
      indihomePausedDay: demoDays.indihomeDay,
      ratnaPlnRetryDate: demoDays.ratnaPlnDueDate,
      netflixFailedDate: demoDays.netflixDueDate,
      spotifyUpcomingDate: demoDays.spotifyDueDate,
      dimasPlnUpcomingDate: demoDays.dimasPlnDueDate,
      youtubeHikeDate: demoDays.youtubeDueDate,
    },
    demoCommands: {
      act3RemindersTargetDate: demoDays.todayWib,
      act4DebitsTargetDate: demoDays.netflixDueDate,
    },
  });
}

if (require.main === module) {
  runSeed()
    .then(async () => {
      await closeDatabase();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error('Database seed failed', {
        error: err instanceof Error ? err.message : String(err),
      });
      await closeDatabase();
      process.exit(1);
    });
}
