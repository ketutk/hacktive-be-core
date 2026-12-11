import 'dotenv/config';
import oracledb from 'oracledb';
import { logger } from '../lib/logger';

const ORACLE_IDENTIFIER_REGEX = /^[A-Z][A-Z0-9_$#]{0,29}$/;
const RESERVED_USERS = new Set(['SYS', 'SYSTEM', 'PDBADMIN', 'DBSNMP', 'OUTLN', 'ANONYMOUS']);

function getRequiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return value;
}

export async function initOracleUser(): Promise<void> {
  const oraclePwd = getRequiredEnv('ORACLE_PWD');
  const targetUser = getRequiredEnv('ORACLE_USER').toUpperCase();
  const targetPassword = getRequiredEnv('ORACLE_PASSWORD');
  const connectString = process.env.ORACLE_CONNECT_STRING?.trim() || 'localhost:1521/FREEPDB1';

  if (!ORACLE_IDENTIFIER_REGEX.test(targetUser)) {
    throw new Error(
      `Invalid ORACLE_USER "${targetUser}". Must start with a letter and contain only A-Z, 0-9, _, $, # (max 30 chars).`
    );
  }

  if (RESERVED_USERS.has(targetUser)) {
    throw new Error(`ORACLE_USER "${targetUser}" is a reserved Oracle system account. Use an application user instead.`);
  }

  if (/["\r\n]/.test(targetPassword)) {
    throw new Error('ORACLE_PASSWORD must not contain double quotes (") or newline characters.');
  }

  let connection: oracledb.Connection | undefined;

  try {
    connection = await oracledb.getConnection({
      user: 'sys',
      password: oraclePwd,
      connectString,
      privilege: oracledb.SYSDBA,
    });

    const result = await connection.execute<{ CNT: number }>(
      'SELECT COUNT(*) AS CNT FROM dba_users WHERE username = :username',
      { username: targetUser },
      { outFormat: oracledb.OUT_FORMAT_OBJECT }
    );

    const userExists = Number(result.rows?.[0]?.CNT ?? 0) > 0;

    if (!userExists) {
      await connection.execute(
        `CREATE USER "${targetUser}" IDENTIFIED BY "${targetPassword}"`
      );
      logger.info('Created Oracle application user', { user: targetUser, connectString });
    } else {
      await connection.execute(
        `ALTER USER "${targetUser}" IDENTIFIED BY "${targetPassword}"`
      );
      logger.info('Oracle application user already exists; synced password and tablespace quota', {
        user: targetUser,
        connectString,
      });
    }

    await connection.execute(
      `GRANT CONNECT, RESOURCE, CREATE SESSION, CREATE TABLE, CREATE VIEW, CREATE SEQUENCE, UNLIMITED TABLESPACE TO "${targetUser}"`
    );
    logger.info('Granted required privileges to Oracle application user', { user: targetUser });
  } finally {
    if (connection) {
      await connection.close();
    }
  }
}

if (require.main === module) {
  initOracleUser()
    .then(() => {
      logger.info('Oracle user initialization completed');
      process.exit(0);
    })
    .catch((error: unknown) => {
      logger.error('Oracle user initialization failed', {
        error: error instanceof Error ? error.message : String(error),
      });
      process.exit(1);
    });
}
