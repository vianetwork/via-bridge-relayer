import { Mutex } from 'async-mutex';
import { ethers } from 'ethers';
import { StalePendingTransactionHandler } from '../../../../src/transaction/handlers/stale/stalePendingTransactionHandler';
import { TransactionStatus } from '../../../../src/entities/transactions.entity';
import { BridgeOrigin } from '../../../../src/types/types';

jest.mock('../../../../src/utils/config', () => ({
  appConfig: {
    transactionBatchSize: 10,
    pendingTxTimeoutMinutes: 30,
    ethWaitBlockConfirmations: 1,
  },
}));
jest.mock('../../../../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const abi = ethers.AbiCoder.defaultAbiCoder();
const message = abi.encode(
  ['uint256', 'uint8', 'address', 'address', 'uint256'],
  [1, 2, ethers.ZeroAddress, ethers.ZeroAddress, 5]
);
const payload = abi.encode(['address', 'bytes'], [ethers.ZeroAddress, message]);

function setup(state: {
  receipts?: Record<string, unknown>;
  waiting?: boolean;
  deliveredBy?: string;
  payload?: string | null;
}) {
  const transactions = {
    getStalePendingTransactions: jest.fn().mockResolvedValue([
      {
        id: 7,
        finalizedTransactionHash: '0x02',
        payload: state.payload === undefined ? payload : state.payload,
      },
    ]),
    updatePending: jest.fn().mockResolvedValue(true),
  };
  const ethereum = {
    getBlockNumber: jest.fn().mockResolvedValue(100),
    getTransactionReceipt: jest.fn(async (hash: string) => state.receipts?.[hash] ?? null),
    getTransaction: jest.fn().mockResolvedValue(state.waiting ? {} : null),
    broadcastTransaction: jest.fn(),
  };
  const withdrawals = {
    findByMessage: jest
      .fn()
      .mockResolvedValue(
        state.deliveredBy && state.deliveredBy !== ethers.ZeroHash
          ? { transactionHash: state.deliveredBy }
          : null
      ),
  };
  const unused = {} as any;
  const handler = new StalePendingTransactionHandler(
    transactions as any,
    unused,
    withdrawals as any,
    unused,
    unused,
    { getStalePendingTransactions: jest.fn().mockResolvedValue([]) } as any,
    unused,
    unused,
    BridgeOrigin.Via,
    unused,
    ethereum as any
  );
  const signRelay = jest.fn().mockResolvedValue({ signed: '0x5161', hash: '0x03' });
  jest
    .spyOn(handler as any, 'getDestinationWallet')
    .mockReturnValue({ signRelay, submissions: new Mutex() });
  jest.spyOn(handler as any, 'getDestinationMessageManagerContract').mockReturnValue({
    getMessageInfo: jest.fn().mockResolvedValue([state.deliveredBy !== undefined]),
  });
  jest.spyOn(handler as any, 'getDestinationBridgeContract').mockReturnValue({
    receiveMessage: { populateTransaction: jest.fn().mockResolvedValue({ to: 'b', data: '0x' }) },
  });
  return { handler, transactions, ethereum };
}

test('a message that no transaction delivered is sent again under a saved hash', async () => {
  const { handler, transactions, ethereum } = setup({});
  transactions.updatePending.mockImplementation(async () => {
    expect(ethereum.broadcastTransaction).not.toHaveBeenCalled();
    return true;
  });
  expect(await handler.handle()).toBe(false);
  expect(transactions.updatePending).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), {
    finalizedTransactionHash: '0x03',
  });
  expect(ethereum.broadcastTransaction).toHaveBeenCalledWith('0x5161');
  expect(transactions.updatePending).toHaveBeenCalledTimes(1);
});

test.each([
  ['its transaction waits for a block', { waiting: true }],
  ['the index does not have the delivery yet', { deliveredBy: ethers.ZeroHash }],
])('while %s, the row stays pending and its timeout starts again', async (_case, state) => {
  const { handler, transactions, ethereum } = setup(state);
  expect(await handler.handle()).toBe(false);
  expect(transactions.updatePending).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), {
    finalizedTransactionHash: '0x02',
  });
  expect(transactions.updatePending).toHaveBeenCalledTimes(1);
  expect(ethereum.broadcastTransaction).not.toHaveBeenCalled();
});

test.each([
  ['is unknown', undefined],
  ['failed', { status: 0, blockNumber: 98 }],
])('when the saved transaction %s, the one that delivered takes its place', async (_case, own) => {
  const { handler, transactions, ethereum } = setup({
    receipts: { '0x02': own, '0x0d': { status: 1, blockNumber: 90 } },
    deliveredBy: '0x0d',
  });
  expect(await handler.handle()).toBe(true);
  expect(transactions.updatePending).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), {
    finalizedTransactionHash: '0x0d',
  });
  expect(transactions.updatePending).toHaveBeenLastCalledWith(
    expect.objectContaining({ finalizedTransactionHash: '0x0d' }),
    { status: TransactionStatus.Finalized, blockNumber: 90 }
  );
  expect(ethereum.broadcastTransaction).not.toHaveBeenCalled();
});

test.each([
  [
    'a failed transaction whose message was never delivered',
    { receipts: { '0x02': { status: 0 } } },
  ],
  ['an unknown transaction of an old row without a payload', { payload: null }],
])('%s is marked as failed', async (_case, state) => {
  const { handler, transactions, ethereum } = setup(state);
  expect(await handler.handle()).toBe(true);
  expect(transactions.updatePending).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), {
    status: TransactionStatus.Failed,
  });
  expect(ethereum.broadcastTransaction).not.toHaveBeenCalled();
});

test('nothing is sent for a row that another worker has changed meanwhile', async () => {
  const { handler, transactions, ethereum } = setup({});
  transactions.updatePending.mockResolvedValue(false);
  expect(await handler.handle()).toBe(false);
  expect(transactions.updatePending).toHaveBeenCalledTimes(1);
  expect(ethereum.broadcastTransaction).not.toHaveBeenCalled();
});
