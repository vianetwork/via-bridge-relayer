import { VaultControllerUpdateHandler } from '../../../../src/transaction/handlers/finalize/vaultControllerUpdateHandler';
import { BridgeOrigin } from '../../../../src/types/types';

jest.mock('../../../../src/utils/config', () => ({ appConfig: { transactionBatchSize: 10 } }));

test('two rows with one delivery put its message into the vault update once', () => {
  const unused = Array(8).fill({}) as any[];
  const handler = new (VaultControllerUpdateHandler as any)(...unused, BridgeOrigin.Via, {}, {});
  const row = { l1BatchNumber: 5, finalizedTransactionHash: '0x02' };
  const event = { transactionHash: '0x02', l1Vault: '0x0A' };
  const groups = handler.groupByL1BatchNumberAndVault(
    [
      { ...row, id: 1 },
      { ...row, id: 2 },
    ],
    new Map([['0x02', event]])
  );
  const [group] = [...groups.values()] as any[];
  expect(group.withdrawalEvents).toEqual([event]);
  expect(group.transactions.map(({ id }: any) => id)).toEqual([1, 2]);
});
