import { StalePendingTransactionHandler } from '../../../../src/transaction/handlers/stale/stalePendingTransactionHandler';
import { BridgeOrigin } from '../../../../src/types/types';
import { TransactionStatus } from '../../../../src/entities/transactions.entity';

jest.mock('../../../../src/utils/config', () => ({
  appConfig: {
    ethWaitBlockConfirmations: 6,
    pendingTxTimeoutMinutes: 45,
    transactionBatchSize: 10,
  },
}));
jest.mock('../../../../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

function setup(origin = BridgeOrigin.Via) {
  let status: TransactionStatus = TransactionStatus.Pending;
  const pending = { id: 1, finalizedTransactionHash: '0x11' };
  const repository = {
    getStalePendingTransactions: async () => [pending],
    updateStalePending: jest.fn(async (id, next) => {
      if (id !== pending.id || status !== TransactionStatus.Pending) return false;
      status = next;
      return true;
    }),
  };
  const destination = { getTransactionReceipt: jest.fn(), getBlockNumber: async () => 106 };
  const vault = { getStalePendingTransactions: async () => [] };
  const handler = new StalePendingTransactionHandler(
    repository as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    vault as any,
    {} as any,
    {} as any,
    origin,
    {} as any,
    destination as any
  );
  return {
    handler,
    destination,
    status: () => status,
    finalize: () => {
      status = TransactionStatus.Finalized;
    },
  };
}

test('a late missing receipt cannot undo concurrent execution finalization', async () => {
  const { handler, destination, status, finalize } = setup();
  destination.getTransactionReceipt.mockImplementation(async () => {
    finalize();
    return null;
  });
  expect(await handler.handle()).toBe(false);
  expect(status()).toBe(TransactionStatus.Finalized);
});

test.each([null, { status: 0, blockNumber: 100 }])(
  'marks a missing or reverted pending attempt failed, case %#',
  async (receipt) => {
    const { handler, destination, status } = setup();
    destination.getTransactionReceipt.mockResolvedValue(receipt);
    expect(await handler.handle()).toBe(true);
    expect(status()).toBe(TransactionStatus.Failed);
  }
);

test.each([BridgeOrigin.Via, BridgeOrigin.Ethereum])(
  'origin %i still requires destination confirmation',
  async (origin) => {
    const { handler, destination, status } = setup(origin);
    destination.getTransactionReceipt
      .mockResolvedValueOnce({ status: 1, blockNumber: 101 })
      .mockResolvedValueOnce({ status: 1, blockNumber: 100, l1BatchNumber: 10 });
    expect(await handler.handle()).toBe(false);
    expect(status()).toBe(TransactionStatus.Pending);
    expect(await handler.handle()).toBe(true);
    expect(status()).toBe(TransactionStatus.Finalized);
  }
);
