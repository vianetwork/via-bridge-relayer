import { ethers } from 'ethers';
import { BridgeInitiatedHandler } from '../../../../src/transaction/handlers/initiate/bridgeInitiatedHandler';
import { BridgeOrigin } from '../../../../src/types/types';
import { TransactionStatus } from '../../../../src/entities/transactions.entity';

jest.mock('../../../../src/utils/config', () => ({
  appConfig: {
    ethWaitBlockConfirmations: 50,
    viaWaitBlockConfirmations: 6,
    transactionBatchSize: 10,
    ethStartingBlock: 90,
    viaStartingBlock: 90,
  },
}));
jest.mock('../../../../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

// The bridge contract wraps each message with the address of its sender.
const wrapped = (message: string) =>
  ethers.AbiCoder.defaultAbiCoder().encode(['address', 'bytes'], [ethers.ZeroAddress, message]);
const event = { id: 'a', transactionHash: '0x01', payload: wrapped('0xab'), blockNumber: 150 };

function setup(origin = BridgeOrigin.Ethereum) {
  const provider = {
    getBlockNumber: jest.fn().mockResolvedValue(200),
    getTransactionReceipt: jest.fn(),
  };
  const transactions = {
    getLastProcessedBlock: jest.fn().mockResolvedValue(100),
    findByPayloads: jest.fn().mockResolvedValue([]),
    create: jest.fn(),
  };
  const l1 = { getEventsSinceBlock: jest.fn().mockResolvedValue([]) };
  const l2 = { getEventsSinceBlock: jest.fn().mockResolvedValue([]) };
  const handler = new BridgeInitiatedHandler(
    transactions as any,
    {} as any,
    {} as any,
    l1 as any,
    l2 as any,
    {} as any,
    {} as any,
    {} as any,
    origin,
    provider as any,
    {} as any
  );
  const getMessageInfo = jest.fn().mockResolvedValue([false]);
  const sendTransaction = jest.fn().mockResolvedValue({ hash: '0x02' });
  jest
    .spyOn(handler as any, 'getDestinationMessageManagerContract')
    .mockReturnValue({ getMessageInfo });
  jest.spyOn(handler as any, 'getDestinationWallet').mockReturnValue({ sendTransaction });
  jest.spyOn(handler as any, 'getDestinationBridgeContract').mockReturnValue({
    receiveMessage: {
      populateTransaction: jest.fn().mockResolvedValue({ to: 'bridge', data: '0xab' }),
    },
  });
  return { handler, provider, transactions, l1, l2, getMessageInfo, sendTransaction };
}

test('empty and known-only pages make no Ethereum calls', async () => {
  const { handler, l1, provider, transactions, sendTransaction } = setup();
  expect(await handler.handle()).toBe(false);
  l1.getEventsSinceBlock.mockResolvedValue([{ ...event, blockNumber: 100 }]);
  transactions.findByPayloads.mockResolvedValue([event]);
  expect(await handler.handle()).toBe(false);
  expect(l1.getEventsSinceBlock).toHaveBeenCalledTimes(2);
  for (const method of Object.values(provider)) expect(method).not.toHaveBeenCalled();
  expect(sendTransaction).not.toHaveBeenCalled();
  expect(transactions.create).not.toHaveBeenCalled();
});

test('only the confirmed page after the head read supplies relay events', async () => {
  const { handler, l1, provider, transactions, getMessageInfo, sendTransaction } = setup();
  l1.getEventsSinceBlock
    .mockResolvedValueOnce([event, { ...event, payload: wrapped('0x03'), blockNumber: 151 }])
    .mockResolvedValueOnce([event]);
  expect(await handler.handle()).toBe(true);
  expect(l1.getEventsSinceBlock.mock.calls).toEqual([
    [100, Number.MAX_SAFE_INTEGER, 10, ''],
    [100, 150, 10, ''],
  ]);
  expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
  expect(getMessageInfo).toHaveBeenCalledTimes(1);
  expect(sendTransaction).toHaveBeenCalledTimes(1);
  expect(transactions.create).toHaveBeenCalledWith(
    expect.objectContaining({
      bridgeInitiatedTransactionHash: event.transactionHash,
      finalizedTransactionHash: '0x02',
      payload: event.payload,
      origin: BridgeOrigin.Ethereum,
      status: TransactionStatus.Pending,
    })
  );
});

test('an event removed during the head read is never sent', async () => {
  const { handler, l1, provider, transactions, sendTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  provider.getBlockNumber.mockImplementation(async () => {
    l1.getEventsSinceBlock.mockResolvedValue([]);
    return 200;
  });
  expect(await handler.handle()).toBe(false);
  expect(l1.getEventsSinceBlock).toHaveBeenLastCalledWith(100, 150, 10, '');
  expect(sendTransaction).not.toHaveBeenCalled();
  expect(transactions.create).not.toHaveBeenCalled();
});

test('a duplicate recorded during the head read does not trigger a send', async () => {
  const { handler, l1, provider, transactions, sendTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  provider.getBlockNumber.mockImplementation(async () => {
    transactions.findByPayloads.mockResolvedValue([event]);
    return 200;
  });
  expect(await handler.handle()).toBe(false);
  expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
  expect(sendTransaction).not.toHaveBeenCalled();
  expect(transactions.create).not.toHaveBeenCalled();
});

test('an unseen hash at the cursor still checks destination state', async () => {
  const { handler, l1, transactions, getMessageInfo, sendTransaction, provider } = setup();
  transactions.getLastProcessedBlock.mockResolvedValue(150);
  transactions.findByPayloads.mockResolvedValue([{ payload: wrapped('0x01') }]);
  l1.getEventsSinceBlock.mockResolvedValue([{ ...event, payload: wrapped('0x01') }, event]);
  getMessageInfo.mockResolvedValue([true]);
  expect(await handler.handle()).toBe(false);
  expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
  expect(getMessageInfo).toHaveBeenCalledTimes(1);
  expect(sendTransaction).not.toHaveBeenCalled();
});

test('does not send an unconfirmed event or advance the cursor on head failure', async () => {
  const { handler, l1, transactions, provider, sendTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValueOnce([{ ...event, blockNumber: 151 }]);
  expect(await handler.handle()).toBe(false);
  l1.getEventsSinceBlock.mockResolvedValueOnce([event]);
  provider.getBlockNumber.mockRejectedValue(new Error('offline'));
  await expect(handler.handle()).rejects.toThrow('offline');
  expect(sendTransaction).not.toHaveBeenCalled();
  expect(transactions.create).not.toHaveBeenCalled();
});

test('keeps the Via origin query bounded by its confirmed head', async () => {
  const { handler, l2 } = setup(BridgeOrigin.Via);
  expect(await handler.handle()).toBe(false);
  expect(l2.getEventsSinceBlock).toHaveBeenCalledWith(100, 194, 10, '');
});

test('returns false on a send error so the worker waits before retrying', async () => {
  const { handler, l1, transactions, sendTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  sendTransaction.mockRejectedValue(new Error('Bridge Error'));
  expect(await handler.handle()).toBe(false);
  expect(sendTransaction).toHaveBeenCalledTimes(1);
  expect(transactions.create).not.toHaveBeenCalled();
});

// Answers like the database: known messages are the ones with a saved row.
function store(transactions: any, saved: string[] = []) {
  const rows = saved.map((payload) => ({ payload }));
  transactions.findByPayloads.mockImplementation(async (payloads: string[]) =>
    rows.filter(({ payload }) => payloads.includes(payload))
  );
  transactions.create.mockImplementation(async (row: any) => rows.push(row));
}

describe.each([BridgeOrigin.Ethereum, BridgeOrigin.Via])('origin %s', (origin) => {
  test('finds a new message behind a full page of known messages', async () => {
    const { handler, l1, l2, transactions } = setup(origin);
    const events = [...Array(11).keys()].map((i) => ({
      ...event,
      id: ethers.toBeHex(i, 4),
      payload: wrapped(ethers.toBeHex(i + 1)),
    }));
    store(
      transactions,
      events.slice(0, 10).map(({ payload }) => payload)
    );
    const source = origin === BridgeOrigin.Ethereum ? l1 : l2;
    source.getEventsSinceBlock.mockImplementation(async (from, _to, limit, afterId) =>
      events
        .filter(
          ({ blockNumber, id }) => blockNumber > from || (blockNumber === from && id > afterId)
        )
        .slice(0, limit)
    );
    expect(await handler.handle()).toBe(true);
    expect(transactions.create.mock.calls.map(([row]) => row.payload)).toEqual([
      events[10].payload,
    ]);
    expect(await handler.handle()).toBe(false);
  });

  test('delivers every message of one transaction once', async () => {
    const { handler, l1, l2, transactions } = setup(origin);
    const events = [event, { ...event, id: 'b', payload: wrapped('0xcd') }];
    store(transactions);
    const source = origin === BridgeOrigin.Ethereum ? l1 : l2;
    source.getEventsSinceBlock.mockResolvedValue(events);
    expect(await handler.handle()).toBe(true);
    expect(await handler.handle()).toBe(false);
    expect(transactions.create.mock.calls.map(([row]) => row.payload)).toEqual(
      events.map(({ payload }) => payload)
    );
  });
});
