import 'reflect-metadata';
import 'dotenv/config';
import { DataSource } from 'typeorm';
import { logger } from '../lib/logger';
import { ALL_ENTITIES } from './entities';
import { InitialSchema1733100000000 } from './migrations/1733100000000-InitialSchema';
import { NotificationsAndDeviceTokens1733200000000 } from './migrations/1733200000000-NotificationsAndDeviceTokens';
import { RemoveZombieInactivityTracking1733300000000 } from './migrations/1733300000000-RemoveZombieInactivityTracking';
import { BillerMaintenanceSchedule1733400000000 } from './migrations/1733400000000-BillerMaintenanceSchedule';

export const AppDataSource = new DataSource({
  type: 'oracle',
  username: process.env.ORACLE_USER || 'SUBSYNC',
  password: process.env.ORACLE_PASSWORD || '',
  connectString: process.env.ORACLE_CONNECT_STRING || 'localhost:1521/FREEPDB1',
  // NEVER enable synchronize on Oracle 23; schema is managed via migrations/DDL only.
  synchronize: false,
  logging: process.env.NODE_ENV === 'development' ? ['error', 'warn'] : ['error'],
  entities: [...ALL_ENTITIES],
  migrations: [
    InitialSchema1733100000000,
    NotificationsAndDeviceTokens1733200000000,
    RemoveZombieInactivityTracking1733300000000,
    BillerMaintenanceSchedule1733400000000,
  ],
  migrationsTableName: 'TYPEORM_MIGRATIONS',
  extra: {
    poolMin: 2,
    poolMax: 10,
    poolIncrement: 2,
  },
});

export async function initializeDatabase(): Promise<DataSource> {
  if (!AppDataSource.isInitialized) {
    await AppDataSource.initialize();
    logger.info('Oracle Database connection initialized (Thin Mode)', {
      connectString: process.env.ORACLE_CONNECT_STRING || 'localhost:1521/FREEPDB1',
      user: process.env.ORACLE_USER || 'SUBSYNC',
    });
  }
  return AppDataSource;
}

export async function closeDatabase(): Promise<void> {
  if (AppDataSource.isInitialized) {
    await AppDataSource.destroy();
    logger.info('Oracle Database connection closed');
  }
}

export async function checkDatabaseHealth(): Promise<'connected' | 'disconnected' | 'degraded'> {
  if (!AppDataSource.isInitialized) {
    return 'disconnected';
  }
  try {
    await AppDataSource.query('SELECT 1 AS OK FROM DUAL');
    return 'connected';
  } catch (error) {
    logger.error('Oracle Database health check failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return 'degraded';
  }
}
