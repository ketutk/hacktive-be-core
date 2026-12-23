/**
 * Bulk demo data for the admin web portal (batch dashboard, retry queue, audit, analytics, inbox).
 *
 *   npm run db:seed:bulk            -> insert once (skips if bulk data already exists)
 *   npm run db:seed:bulk -- --fresh -> delete previous bulk data, then insert again (dates relative to now)
 *
 * Bulk rows are tagged so they can be wiped safely without touching base seed data:
 *   users CIF 'CIFB%', billers in BULK_BILLERS, transactions idempotency 'bulk-%', notifications dedup 'bulk-%'.
 * Requires `npm run db:seed` first (base admins budi.ops / sari.biz).
 */
import bcrypt from 'bcryptjs';
import { In, Like } from 'typeorm';
import { Money } from '../../lib/money';
import { logger } from '../../lib/logger';
import { closeDatabase, initializeDatabase } from '../data-source';
import {
  AccountEntity,
  AdminUserEntity,
  BillerEntity,
  NotificationEntity,
  SubscriptionMandateEntity,
  TransactionLogEntity,
  UserEntity,
} from '../entities';

// 50 customers + 44 bulk billers (50 billers incl. the 6 base ones in seed.ts) so every table paginates.
// Note: YOUTUBE_PREM and VIDIO_PLAT are owned by base seed.ts — never list or wipe them here!
const CUSTOMERS = 50;
const MONTHS_OF_HISTORY = 6;
const CIF_PREFIX = 'CIFB';

// Deterministic PRNG so every --fresh run produces the same shape of data.
let seed = 20261210;
const rand = () => ((seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296);
const pick = <T>(arr: readonly T[]): T => arr[Math.floor(rand() * arr.length)];
const between = (min: number, max: number) => Math.floor(min + rand() * (max - min + 1));

type Cat = 'STREAMING' | 'UTILITIES' | 'SAAS' | 'TELCO';
interface BulkBiller {
  billerCode: string;
  displayName: string;
  category: Cat;
  fixed?: string; // FIXED amount; DYNAMIC when omitted
  fee: string;
  merchantFee: string;
  ref: 'email' | 'digits12' | 'digits11' | 'phone';
  status?: 'MAINTENANCE' | 'INACTIVE';
}

const BULK_BILLERS: BulkBiller[] = [
  { billerCode: 'DISNEY_HOTSTAR', displayName: 'Disney+ Hotstar', category: 'STREAMING', fixed: '39000.00', fee: '1500.00', merchantFee: '0.00', ref: 'email' },
  { billerCode: 'PRIME_VIDEO', displayName: 'Prime Video', category: 'STREAMING', fixed: '59000.00', fee: '1500.00', merchantFee: '0.00', ref: 'email', status: 'MAINTENANCE' },
  { billerCode: 'PDAM_JAKARTA', displayName: 'PAM Jaya Jakarta', category: 'UTILITIES', fee: '2500.00', merchantFee: '1000.00', ref: 'digits11' },
  { billerCode: 'PGN_GAS', displayName: 'PGN Gas Rumah Tangga', category: 'UTILITIES', fee: '2500.00', merchantFee: '1000.00', ref: 'digits12' },
  { billerCode: 'BPJS_KES', displayName: 'BPJS Kesehatan', category: 'UTILITIES', fee: '2500.00', merchantFee: '0.00', ref: 'digits12' },
  { billerCode: 'TSEL_HALO', displayName: 'Telkomsel Halo', category: 'TELCO', fee: '2500.00', merchantFee: '1500.00', ref: 'phone' },
  { billerCode: 'XL_PRIORITAS', displayName: 'XL Prioritas', category: 'TELCO', fee: '2500.00', merchantFee: '1500.00', ref: 'phone' },
  { billerCode: 'BIZNET_HOME', displayName: 'Biznet Home', category: 'TELCO', fee: '2500.00', merchantFee: '1500.00', ref: 'digits12', status: 'MAINTENANCE' },
  { billerCode: 'FIRSTMEDIA', displayName: 'First Media', category: 'TELCO', fee: '2500.00', merchantFee: '1500.00', ref: 'digits12', status: 'INACTIVE' },
  { billerCode: 'MS365_FAMILY', displayName: 'Microsoft 365 Family', category: 'SAAS', fixed: '119000.00', fee: '2000.00', merchantFee: '0.00', ref: 'email' },
  { billerCode: 'CANVA_PRO', displayName: 'Canva Pro', category: 'SAAS', fixed: '95000.00', fee: '2000.00', merchantFee: '0.00', ref: 'email' },
  { billerCode: 'GOOGLE_ONE', displayName: 'Google One 2TB', category: 'SAAS', fixed: '135000.00', fee: '2000.00', merchantFee: '0.00', ref: 'email' },
  { billerCode: 'ADOBE_CC', displayName: 'Adobe Creative Cloud', category: 'SAAS', fixed: '345000.00', fee: '2500.00', merchantFee: '0.00', ref: 'email' },
  { billerCode: 'NOTION_PLUS', displayName: 'Notion Plus', category: 'SAAS', fixed: '160000.00', fee: '2000.00', merchantFee: '0.00', ref: 'email' },
  // Compact rows: [code, name, category, fixed amount or undefined for DYNAMIC]
  ...([
    ['VIU_PREMIUM', 'Viu Premium', 'STREAMING', '30000.00'],
    ['WETV_VIP', 'WeTV VIP', 'STREAMING', '39000.00'],
    ['IQIYI_VIP', 'iQIYI VIP', 'STREAMING', '35000.00'],
    ['APPLE_MUSIC', 'Apple Music', 'STREAMING', '55000.00'],
    ['JOOX_VIP', 'JOOX VIP', 'STREAMING', '25000.00'],
    ['CATCHPLAY_PLUS', 'Catchplay+', 'STREAMING', '45000.00'],
    ['MOLA_TV', 'Mola TV', 'STREAMING', '49000.00'],
    ['GENFLIX', 'Genflix', 'STREAMING', '20000.00'],
    ['PDAM_SURABAYA', 'PDAM Surya Sembada', 'UTILITIES', undefined],
    ['PDAM_BANDUNG', 'PDAM Tirtawening', 'UTILITIES', undefined],
    ['PBB_JAKARTA', 'PBB DKI Jakarta', 'UTILITIES', undefined],
    ['IPL_GRIYA_ASRI', 'IPL Griya Asri', 'UTILITIES', '750000.00'],
    ['BPJS_TK', 'BPJS Ketenagakerjaan', 'UTILITIES', undefined],
    ['PGN_BISNIS', 'PGN Gas Bisnis', 'UTILITIES', undefined],
    ['INDOSAT_PASCA', 'Indosat Pascabayar', 'TELCO', undefined],
    ['SMARTFREN_PASCA', 'Smartfren Pascabayar', 'TELCO', undefined],
    ['TRI_PASCA', 'Tri Pascabayar', 'TELCO', undefined],
    ['MYREPUBLIC', 'MyRepublic', 'TELCO', '330000.00'],
    ['ICONNET', 'ICONNET', 'TELCO', '250000.00'],
    ['MNC_PLAY', 'MNC Play', 'TELCO', '299000.00'],
    ['BYU_PLAN', 'by.U Plan', 'TELCO', '50000.00'],
    ['CHATGPT_PLUS', 'ChatGPT Plus', 'SAAS', '350000.00'],
    ['DROPBOX_PLUS', 'Dropbox Plus', 'SAAS', '180000.00'],
    ['ZOOM_PRO', 'Zoom Pro', 'SAAS', '220000.00'],
    ['GITHUB_PRO', 'GitHub Pro', 'SAAS', '68000.00'],
    ['SLACK_PRO', 'Slack Pro', 'SAAS', '130000.00'],
    ['ICLOUD_200', 'iCloud+ 200GB', 'SAAS', '45000.00'],
    ['LINKEDIN_PREM', 'LinkedIn Premium', 'SAAS', '480000.00'],
    ['DUOLINGO_SUPER', 'Duolingo Super', 'SAAS', '92000.00'],
    ['GRAMMARLY_PREM', 'Grammarly Premium', 'SAAS', '190000.00'],
  ] as const).map(([billerCode, displayName, category, fixed]): BulkBiller => ({
    billerCode,
    displayName,
    category,
    fixed,
    fee: category === 'STREAMING' ? '1500.00' : category === 'SAAS' ? '2000.00' : '2500.00',
    merchantFee: category === 'TELCO' ? '1500.00' : category === 'UTILITIES' ? '1000.00' : '0.00',
    ref: category === 'TELCO' ? 'phone' : category === 'UTILITIES' ? 'digits12' : 'email',
  })),
];

/** Base-seed biller that gets a live timeout incident today (drives the Insiden Biller page). */
const INCIDENT_BILLER = 'NETFLIX_STD';

/** Legacy bulk biller codes removed from BULK_BILLERS (kept only for wipeBulk cleanup of older DBs). */
const LEGACY_BULK_BILLER_CODES = ['VIDIO_PLATINUM'] as const;

const REGEX: Record<BulkBiller['ref'], string> = {
  email: '^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\\.[a-zA-Z]{2,}$',
  digits12: '^[0-9]{12}$',
  digits11: '^[0-9]{11}$',
  phone: '^08[0-9]{8,11}$',
};

const FIRST = ['Andi', 'Bayu', 'Citra', 'Dewi', 'Eka', 'Fajar', 'Gita', 'Hendra', 'Indah', 'Joko', 'Kirana', 'Lukman', 'Maya', 'Nadia', 'Oki', 'Putri', 'Rizky', 'Sinta', 'Taufik', 'Wulan'];
const LAST = ['Pratama', 'Saputra', 'Lestari', 'Wijaya', 'Hidayat', 'Nugroho', 'Kurniawan', 'Permata', 'Santoso', 'Rahmawati'];

const FAILURES = [
  { code: '402', reason: 'Saldo rekening tidak mencukupi' },
  { code: '400', reason: 'Nomor pelanggan tidak terdaftar di mitra' },
  { code: '409', reason: 'Tagihan sudah dibayar melalui kanal lain' },
];
const RETRYABLE = [
  { code: '504', reason: 'Partner Direct API Gateway Timeout' },
  { code: '503', reason: 'Partner sedang maintenance' },
  { code: '502', reason: 'Bad gateway dari mitra biller' },
  // Also queued (Figma tabs): balance may be topped up, reference needs customer follow-up.
  { code: '402', reason: 'Saldo rekening tidak mencukupi' },
  { code: '402', reason: 'Saldo rekening tidak mencukupi' },
  { code: '400', reason: 'Nomor pelanggan tidak valid di mitra' },
];

const digits = (n: number) => Array.from({ length: n }, () => between(0, 9)).join('');

function refFor(kind: BulkBiller['ref'], email: string, phone: string): string {
  if (kind === 'email') return email;
  if (kind === 'phone') return phone;
  return digits(kind === 'digits12' ? 12 : 11);
}

/** Today in WIB at hh:mm, clamped so it is never in the future. */
function todayWibAt(hour: number, minute: number): Date {
  const wibDate = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jakarta' }).format(new Date());
  const at = new Date(`${wibDate}T${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}:00+07:00`);
  return at > new Date() ? new Date(Date.now() - between(1, 30) * 60_000) : at;
}

async function wipeBulk(): Promise<void> {
  const ds = await initializeDatabase();
  await ds.transaction(async (m) => {
    const users = await m.getRepository(UserEntity).find({ where: { cifNumber: Like(`${CIF_PREFIX}%`) } });
    const userIds = users.map((u) => u.userId);
    const billers = await m.getRepository(BillerEntity).find({
      where: {
        billerCode: In([...BULK_BILLERS.map((b) => b.billerCode), ...LEGACY_BULK_BILLER_CODES]),
      },
    });
    const mandateRepo = m.getRepository(SubscriptionMandateEntity);
    const mandates = userIds.length || billers.length
      ? await mandateRepo.find({
          where: [
            ...(userIds.length ? [{ userId: In(userIds) }] : []),
            ...(billers.length ? [{ billerId: In(billers.map((b) => b.billerId)) }] : []),
          ],
        })
      : [];
    const mandateIds = mandates.map((x) => x.mandateId);

    // Children first (FK order). Transactions/notifications created later by scheduler runs are included.
    await m.getRepository(TransactionLogEntity).delete({ idempotencyKey: Like('bulk-%') });
    if (mandateIds.length) await m.getRepository(TransactionLogEntity).delete({ mandateId: In(mandateIds) });
    await m.getRepository(NotificationEntity).delete({ dedupKey: Like('bulk-%') });
    if (userIds.length) await m.getRepository(NotificationEntity).delete({ userId: In(userIds) });
    if (mandateIds.length) await mandateRepo.delete({ mandateId: In(mandateIds) });
    if (userIds.length) {
      await m.query(`DELETE FROM NOTIFICATION_PREFERENCES WHERE USER_ID IN (${userIds.join(',')})`);
      await m.query(`DELETE FROM REFRESH_TOKENS WHERE USER_ID IN (${userIds.join(',')})`);
      await m.getRepository(AccountEntity).delete({ userId: In(userIds) });
      await m.getRepository(UserEntity).delete({ userId: In(userIds) });
    }
    if (billers.length) await m.getRepository(BillerEntity).delete({ billerId: In(billers.map((b) => b.billerId)) });
  });
  logger.info('Bulk seed data removed');
}

export async function runBulkSeed(fresh: boolean): Promise<void> {
  if (fresh) await wipeBulk();
  const ds = await initializeDatabase();
  const passwordHash = await bcrypt.hash('Password123!', 10);

  await ds.transaction(async (m) => {
    const userRepo = m.getRepository(UserEntity);
    if (await userRepo.findOne({ where: { cifNumber: `${CIF_PREFIX}0001` } })) {
      logger.info('Bulk data already present; run with --fresh to rebuild it');
      return;
    }

    // Admins: SUPER_ADMIN + a second ops user, so every role can be tested.
    const adminRepo = m.getRepository(AdminUserEntity);
    for (const a of [
      { username: 'super.admin', email: 'super.admin@bni.co.id', fullName: 'Super Admin SubSync', role: 'SUPER_ADMIN' as const },
      { username: 'rina.ops', email: 'rina.ops@bni.co.id', fullName: 'Rina Maharani', role: 'ADMIN_OPS' as const },
    ]) {
      if (!(await adminRepo.findOne({ where: { username: a.username } }))) {
        await adminRepo.save(adminRepo.create({ ...a, passwordHash, status: 'ACTIVE' }));
      }
    }
    const admins = await adminRepo.find({ where: { status: 'ACTIVE' } });

    // Billers
    const billerRepo = m.getRepository(BillerEntity);
    const billers = await billerRepo.save(
      BULK_BILLERS.map((b) =>
        billerRepo.create({
          billerCode: b.billerCode,
          displayName: b.displayName,
          category: b.category,
          billingNature: b.fixed ? 'FIXED' : 'DYNAMIC',
          fixedAmount: Money.from(b.fixed ?? '0.00'),
          bniFee: Money.from(b.fee),
          merchantFee: Money.from(b.merchantFee),
          regexValidator: REGEX[b.ref],
          endpointUrl: `https://api.partner.mock/v1/${b.billerCode.toLowerCase()}/charge`,
          status: b.status ?? 'ACTIVE',
          ...(b.status === 'MAINTENANCE'
            ? {
                maintenanceReason: 'Pemeliharaan terjadwal mitra',
                maintenanceNote: 'Mitra mengonfirmasi upgrade sistem penagihan.',
                maintenanceAt: new Date(Date.now() - 3 * 3_600_000),
                // One biller reactivates automatically (cron), the other waits for manual action.
                reactivateAt: b.billerCode === 'PRIME_VIDEO' ? new Date(Date.now() + 20 * 3_600_000) : null,
              }
            : {}),
        })
      ),
      { chunk: 50 }
    );
    const meta = new Map(BULK_BILLERS.map((b) => [b.billerCode, b]));
    // Base-seed billers join the pool so their dashboards are populated too (never wiped by wipeBulk).
    const pool = [...billers, ...(await billerRepo.find({ where: { billerCode: In(['SPOTIFY_PREM', 'NETFLIX_STD', 'PLN_POST', 'TELKOM_INDI', 'YOUTUBE_PREM']) } }))].filter(
      (b) => b.status !== 'INACTIVE'
    );

    // Customers + accounts
    const users = await userRepo.save(
      Array.from({ length: CUSTOMERS }, (_, i) => {
        const n = String(i + 1).padStart(4, '0');
        const first = pick(FIRST);
        const last = pick(LAST);
        return userRepo.create({
          cifNumber: `${CIF_PREFIX}${n}`,
          email: `${first}.${last}.${n}@mail.test`.toLowerCase(),
          passwordHash,
          fullName: `${first} ${last}`,
          phoneNumber: `0812${digits(8)}`,
          status: i % 29 === 7 ? 'SUSPENDED' : 'ACTIVE',
        });
      }),
      { chunk: 50 }
    );
    const accountRepo = m.getRepository(AccountEntity);
    const accounts = await accountRepo.save(
      users.map((u, i) =>
        accountRepo.create({
          userId: u.userId,
          accountNumber: `77${String(i + 1).padStart(8, '0')}`,
          accountType: pick(['BNI TAPLUS', 'BNI TAPLUS MUDA', 'BNI TAPLUS BISNIS']),
          // ~1 in 8 customers has a thin balance -> realistic insufficient-funds failures
          balance: Money.from(i % 8 === 3 ? `${between(5, 90)}000.00` : `${between(2, 60)}500000.00`),
          currency: 'IDR',
          status: i % 23 === 11 ? 'DORMANT' : 'ACTIVE',
        })
      ),
      { chunk: 50 }
    );

    // Mandates: 2–4 distinct billers per customer
    const mandateRepo = m.getRepository(SubscriptionMandateEntity);
    const mandateRows = users.flatMap((u, i) => {
      let chosen = [...pool].sort(() => rand() - 0.5).slice(0, between(2, 4));
      // Every 3rd customer subscribes to the incident biller so today's outage has volume.
      const incident = pool.find((b) => b.billerCode === INCIDENT_BILLER);
      if (incident && i % 3 === 0 && !chosen.includes(incident)) chosen = [incident, ...chosen.slice(1)];
      return chosen.map((b) => {
        const fixed = b.billingNature === 'FIXED';
        const amount = fixed ? b.fixedAmount.toFixed(2) : `${between(80, 2400)}000.00`;
        const kind = meta.get(b.billerCode)?.ref ?? (fixed ? 'email' : 'digits12');
        const r = rand();
        return mandateRepo.create({
          userId: u.userId,
          accountId: accounts[i].accountId,
          billerId: b.billerId,
          customerRefNumber: refFor(kind, u.email, u.phoneNumber),
          billingCycleDay: between(1, 28),
          biometricToken: `BIO-TOK-BULK-${u.userId}-${b.billerId}`,
          isBiometricVerified: true,
          status: r < 0.8 ? 'ACTIVE' : r < 0.92 ? 'PAUSED' : 'TERMINATED',
          lastDetectedAmount: Money.from(amount),
        });
      });
    });
    const mandates = await mandateRepo.save(mandateRows, { chunk: 100 });
    const billerById = new Map(pool.map((b) => [b.billerId, b]));

    // Transactions: monthly history on each cycle day + today's 05:15 WIB batch
    const txRepo = m.getRepository(TransactionLogEntity);
    const txRows: TransactionLogEntity[] = [];
    const now = new Date();
    for (const md of mandates) {
      const b = billerById.get(md.billerId)!;
      const fee = b.bniFee.toFixed(2);
      const amountFor = () => (b.billingNature === 'FIXED' ? b.fixedAmount.toFixed(2) : `${between(80, 2400)}000.00`);
      const isIncident = b.billerCode === INCIDENT_BILLER;
      const push = (executedAt: Date, key: string, recent: boolean, today = false) => {
        const amount = amountFor();
        const r = rand();
        let outcome: 'SUCCESS' | 'FAILED' | 'RETRY_QUEUE' =
          r < 0.88 ? 'SUCCESS' : r < 0.94 ? 'FAILED' : recent ? 'RETRY_QUEUE' : 'FAILED';
        // Today: healthy billers mostly succeed; the incident biller mostly times out.
        if (today) outcome = isIncident ? (r < 0.75 ? 'RETRY_QUEUE' : 'SUCCESS') : r < 0.95 ? 'SUCCESS' : r < 0.975 ? 'FAILED' : 'RETRY_QUEUE';
        const f =
          outcome === 'FAILED'
            ? pick(FAILURES)
            : outcome === 'RETRY_QUEUE'
              ? isIncident && today
                ? RETRYABLE[0]
                : pick(RETRYABLE)
              : null;
        txRows.push(
          txRepo.create({
            mandateId: md.mandateId,
            amount: Money.from(amount),
            feeAmount: Money.from(fee),
            totalDebited: Money.add(amount, fee),
            status: outcome,
            responseCode: f?.code ?? '200',
            failureReason: f?.reason ?? null,
            retryCount: outcome === 'RETRY_QUEUE' ? between(1, 2) : outcome === 'FAILED' ? 3 : 0,
            idempotencyKey: key,
            executedAt,
          })
        );
      };

      for (let back = MONTHS_OF_HISTORY; back >= 1; back--) {
        const d = new Date(now.getFullYear(), now.getMonth() - back, md.billingCycleDay, 5, between(15, 50));
        if (md.status === 'TERMINATED' && back < 2) continue;
        push(d, `bulk-${md.mandateId}-m${back}`, back === 1);
      }
      // Current month, if the cycle day already passed (and not today: today is handled below)
      const thisMonth = new Date(now.getFullYear(), now.getMonth(), md.billingCycleDay, 5, between(15, 50));
      if (thisMonth < now && thisMonth.getDate() !== now.getDate()) push(thisMonth, `bulk-${md.mandateId}-m0`, true);
      // ~40% of active mandates (all of the incident biller) are in today's batch
      if (md.status === 'ACTIVE' && (isIncident || rand() < 0.4)) {
        const at = isIncident ? todayWibAt(5, between(21, 31)) : todayWibAt(5, between(5, 45));
        push(at, `bulk-${md.mandateId}-today`, true, true);
      }
    }
    // A few PENDING rows in today's batch (still in flight)
    for (const md of mandates.filter((x) => x.status === 'ACTIVE').slice(0, 6)) {
      const b = billerById.get(md.billerId)!;
      const amount = b.billingNature === 'FIXED' ? b.fixedAmount.toFixed(2) : '150000.00';
      txRows.push(
        txRepo.create({
          mandateId: md.mandateId,
          amount: Money.from(amount),
          feeAmount: Money.from(b.bniFee.toFixed(2)),
          totalDebited: Money.add(amount, b.bniFee.toFixed(2)),
          status: 'PENDING',
          responseCode: null,
          failureReason: null,
          retryCount: 0,
          idempotencyKey: `bulk-${md.mandateId}-pending`,
          executedAt: todayWibAt(5, 50),
        })
      );
    }
    const txs = await txRepo.save(txRows, { chunk: 200 });

    // Admin inbox
    const notifRepo = m.getRepository(NotificationEntity);
    const retry = txs.filter((t) => t.status === 'RETRY_QUEUE');
    const maint = billers.filter((b) => b.status === 'MAINTENANCE');
    const notifs: NotificationEntity[] = [];
    admins.forEach((a, ai) => {
      retry.slice(0, 8).forEach((t, i) =>
        notifs.push(
          notifRepo.create({
            userId: null,
            adminId: a.adminId,
            category: 'OPERATIONS',
            eventType: 'RETRY_QUEUE_ALERT',
            title: `Transaksi #${t.transactionId} masuk Retry Queue`,
            body: `${t.failureReason} (kode ${t.responseCode}). Retry otomatis berikutnya dijadwalkan.`,
            referenceType: 'TRANSACTION',
            referenceId: String(t.transactionId),
            metadataJson: JSON.stringify({ responseCode: t.responseCode, retryCount: t.retryCount }),
            channel: 'IN_APP',
            deliveryStatus: 'SENT',
            isRead: i % 3 === 0,
            readAt: i % 3 === 0 ? new Date() : null,
            dedupKey: `bulk-ntf-${a.adminId}-rq-${t.transactionId}`,
          })
        )
      );
      maint.forEach((b) =>
        notifs.push(
          notifRepo.create({
            userId: null,
            adminId: a.adminId,
            category: 'SYSTEM',
            eventType: 'BILLER_MAINTENANCE',
            title: `${b.displayName} dalam mode Maintenance`,
            body: 'Autodebet ke biller ini ditahan sampai status kembali Aktif.',
            referenceType: 'BILLER',
            referenceId: String(b.billerId),
            metadataJson: null,
            channel: 'IN_APP',
            deliveryStatus: 'SENT',
            isRead: false,
            readAt: null,
            dedupKey: `bulk-ntf-${a.adminId}-mt-${b.billerId}`,
          })
        )
      );
      notifs.push(
        notifRepo.create({
          userId: null,
          adminId: a.adminId,
          category: 'OPERATIONS',
          eventType: 'DAILY_BATCH_SUMMARY',
          title: 'Ringkasan batch autodebet 05:15 WIB',
          body: `Batch harian selesai: ${txs.filter((t) => t.idempotencyKey.endsWith('-today')).length} transaksi diproses.`,
          referenceType: null,
          referenceId: null,
          metadataJson: null,
          channel: 'IN_APP',
          deliveryStatus: 'SENT',
          isRead: ai % 2 === 1,
          readAt: ai % 2 === 1 ? new Date() : null,
          dedupKey: `bulk-ntf-${a.adminId}-batch`,
        })
      );
    });
    await notifRepo.save(notifs, { chunk: 100 });

    logger.info('Bulk seed completed', {
      billers: billers.length,
      customers: users.length,
      mandates: mandates.length,
      transactions: txs.length,
      retryQueue: retry.length,
      adminNotifications: notifs.length,
    });
  });
}

if (require.main === module) {
  runBulkSeed(process.argv.includes('--fresh'))
    .then(async () => {
      await closeDatabase();
      process.exit(0);
    })
    .catch(async (err) => {
      logger.error('Bulk seed failed', { error: err instanceof Error ? err.message : String(err) });
      await closeDatabase();
      process.exit(1);
    });
}
