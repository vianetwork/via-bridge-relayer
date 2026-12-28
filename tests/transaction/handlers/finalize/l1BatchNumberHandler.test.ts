import { ethers } from 'ethers';
import { L1BatchNumberHandler } from '../../../../src/transaction/handlers/finalize/l1BatchNumberHandler';
import { BridgeOrigin } from '../../../../src/types/types';

jest.mock('../../../../src/utils/config', () => ({ appConfig: { transactionBatchSize: 10 } }));
jest.mock('../../../../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const viaBridge = '0x00000000000000000000000000000000000000ab';
const receipt = (payload: string, l1BatchNumber: number | null = 5) => ({
  status: 1,
  blockNumber: 40,
  l1BatchNumber,
  logs: [
    {
      address: viaBridge,
      topics: [ethers.id('MessageSent(bytes)')],
      data: ethers.AbiCoder.defaultAbiCoder().encode(['bytes'], [payload]),
    },
  ],
});

test.each([
  ['sends its message in a sealed batch gets the number', receipt('0xab'), 5],
  ['was removed by a rollback goes to the end of the queue', null, null],
  ['sends another message since a rollback goes to the end of the queue', receipt('0xcd'), null],
  ['waits for its batch goes to the end of the queue', receipt('0xab', null), null],
])('a withdrawal that %s', async (_case, found, expected) => {
  const transactions = {
    getFinalizedTransactionsWithoutL1BatchNumber: jest
      .fn()
      .mockResolvedValue([
        { id: 7, bridgeInitiatedTransactionHash: '0x01', payload: '0xab', originBlockNumber: 40 },
      ]),
    updateL1BatchNumber: jest.fn(),
  };
  const unused = {} as any;
  const handler = new L1BatchNumberHandler(
    transactions as any,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    { viaBridge } as any,
    BridgeOrigin.Via,
    { getTransactionReceipt: jest.fn().mockResolvedValue(found) } as any,
    unused
  );
  expect(await handler.handle()).toBe(expected !== null);
  expect(transactions.updateL1BatchNumber.mock.calls).toEqual([[7, expected]]);
});
