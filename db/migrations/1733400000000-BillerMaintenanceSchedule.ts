import { MigrationInterface, QueryRunner } from 'typeorm';

/**
 * Adds maintenance context to BILLERS so ops can record why a biller is in MAINTENANCE
 * and optionally schedule automatic reactivation (picked up by the per-minute cron).
 * Idempotent: each column is added only when missing.
 */
const COLUMNS: Array<[string, string]> = [
  ['MAINTENANCE_REASON', 'VARCHAR2(150)'],
  ['MAINTENANCE_NOTE', 'VARCHAR2(500)'],
  ['MAINTENANCE_AT', 'TIMESTAMP'],
  ['REACTIVATE_AT', 'TIMESTAMP'],
];

export class BillerMaintenanceSchedule1733400000000 implements MigrationInterface {
  public readonly name = 'BillerMaintenanceSchedule1733400000000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    for (const [column, type] of COLUMNS) {
      await queryRunner.query(`
        DECLARE
          v_cnt NUMBER := 0;
        BEGIN
          SELECT COUNT(*) INTO v_cnt FROM user_tab_cols
          WHERE table_name = 'BILLERS' AND column_name = '${column}';
          IF v_cnt = 0 THEN
            EXECUTE IMMEDIATE 'ALTER TABLE BILLERS ADD (${column} ${type})';
          END IF;
        END;
      `);
    }
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    for (const [column] of COLUMNS) {
      await queryRunner.query(`
        BEGIN
          FOR col IN (
            SELECT column_name FROM user_tab_cols
            WHERE table_name = 'BILLERS' AND column_name = '${column}'
          ) LOOP
            EXECUTE IMMEDIATE 'ALTER TABLE BILLERS DROP COLUMN ' || col.column_name;
          END LOOP;
        END;
      `);
    }
  }
}
