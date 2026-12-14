import { MigrationInterface, QueryRunner } from 'typeorm';

export class AddL1BatchFinalizedStatus1735228800000 implements MigrationInterface {
  name = 'AddL1BatchFinalizedStatus1735228800000';

  public async up(queryRunner: QueryRunner): Promise<void> {
    // This migration predates table creation on fresh installs.
    // Renaming it would rerun the conversion on databases where status 5 already means batch finalization.
    if (!(await queryRunner.hasTable('transactions'))) return;
    await queryRunner.query(`UPDATE "transactions" SET "status" = 6 WHERE "status" = 5`);
  }

  public async down(queryRunner: QueryRunner): Promise<void> {
    // Downgrading collapses L1BatchFinalized into Finalized and restores the old VaultUpdated value.
    if (!(await queryRunner.hasTable('transactions'))) return;
    await queryRunner.query(`UPDATE "transactions" SET "status" = 2 WHERE "status" = 5`);
    await queryRunner.query(`UPDATE "transactions" SET "status" = 5 WHERE "status" = 6`);
  }
}
