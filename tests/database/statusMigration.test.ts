import type { QueryRunner } from 'typeorm';
import { AddL1BatchFinalizedStatus1735228800000 } from '../../src/migrations/1735228800000-AddL1BatchFinalizedStatus';

test.each(['up', 'down'] as const)(
  'status migration %s tolerates an absent transactions table',
  async (direction) => {
    const query = jest.fn();
    const runner = { hasTable: async (name: string) => name !== 'transactions', query };
    await new AddL1BatchFinalizedStatus1735228800000()[direction](runner as unknown as QueryRunner);
    expect(query).not.toHaveBeenCalled();
  }
);

test('upgrade converts only the old VaultUpdated status on existing tables', async () => {
  const query = jest.fn();
  const runner = { hasTable: async (name: string) => name === 'transactions', query };
  await new AddL1BatchFinalizedStatus1735228800000().up(runner as unknown as QueryRunner);
  expect(query).toHaveBeenCalledTimes(1);
  expect(query).toHaveBeenCalledWith('UPDATE "transactions" SET "status" = 6 WHERE "status" = 5');
});
