import { Mutex } from 'async-mutex';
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
const abi = ethers.AbiCoder.defaultAbiCoder();
const vault = '0x' + '0a'.repeat(20);
const receiver = '0x' + '0b'.repeat(20);
const message = (nonce: string) =>
  abi.encode(
    ['uint256', 'uint8', 'address', 'address', 'uint256'],
    [nonce, 2, vault, receiver, 2n ** 60n + 1n]
  );
const wrapped = (nonce: string) =>
  abi.encode(['address', 'bytes'], [ethers.ZeroAddress, message(nonce)]);
const event = { id: 'a', transactionHash: '0x01', payload: wrapped('0xab'), blockNumber: 150 };

function setup(origin = BridgeOrigin.Ethereum) {
  const provider = {
    getBlockNumber: jest.fn().mockResolvedValue(200),
    getTransactionReceipt: jest.fn(),
  };
  const transactions = {
    getLastProcessedBlock: jest.fn().mockResolvedValue(100),
    findByPayloads: jest.fn().mockResolvedValue([]),
    updateOrigin: jest.fn(),
    create: jest.fn(),
  };
  const l1 = { getEventsSinceBlock: jest.fn().mockResolvedValue([]) };
  const l2 = { getEventsSinceBlock: jest.fn().mockResolvedValue([]) };
  const broadcastTransaction = jest.fn();
  const executions = { findByMessage: jest.fn().mockResolvedValue(null) };
  const handler = new BridgeInitiatedHandler(
    transactions as any,
    executions as any,
    executions as any,
    l1 as any,
    l2 as any,
    {} as any,
    {} as any,
    {} as any,
    origin,
    provider as any,
    { broadcastTransaction } as any
  );
  const getMessageInfo = jest.fn().mockResolvedValue([false]);
  const signRelay = jest.fn().mockResolvedValue({ signed: '0x5161', hash: '0x02' });
  jest
    .spyOn(handler as any, 'getDestinationMessageManagerContract')
    .mockReturnValue({ getMessageInfo });
  jest
    .spyOn(handler as any, 'getDestinationWallet')
    .mockReturnValue({ signRelay, submissions: new Mutex() });
  jest.spyOn(handler as any, 'getDestinationBridgeContract').mockReturnValue({
    receiveMessage: {
      populateTransaction: jest.fn().mockResolvedValue({ to: 'bridge', data: '0xab' }),
    },
  });
  return {
    handler,
    provider,
    transactions,
    l1,
    l2,
    getMessageInfo,
    broadcastTransaction,
    executions,
  };
}

test('empty and known-only pages make no Ethereum calls', async () => {
  const { handler, l1, provider, transactions, broadcastTransaction } = setup();
  expect(await handler.handle()).toBe(false);
  l1.getEventsSinceBlock.mockResolvedValue([{ ...event, blockNumber: 100 }]);
  transactions.findByPayloads.mockResolvedValue([event]);
  expect(await handler.handle()).toBe(false);
  expect(l1.getEventsSinceBlock).toHaveBeenCalledTimes(2);
  for (const method of Object.values(provider)) expect(method).not.toHaveBeenCalled();
  expect(broadcastTransaction).not.toHaveBeenCalled();
  expect(transactions.create).not.toHaveBeenCalled();
});

test('only the confirmed page after the head read supplies relay events', async () => {
  const { handler, l1, provider, transactions, getMessageInfo, broadcastTransaction } = setup();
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
  expect(broadcastTransaction).toHaveBeenCalledTimes(1);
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
  const { handler, l1, provider, transactions, broadcastTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  provider.getBlockNumber.mockImplementation(async () => {
    l1.getEventsSinceBlock.mockResolvedValue([]);
    return 200;
  });
  expect(await handler.handle()).toBe(false);
  expect(l1.getEventsSinceBlock).toHaveBeenLastCalledWith(100, 150, 10, '');
  expect(broadcastTransaction).not.toHaveBeenCalled();
  expect(transactions.create).not.toHaveBeenCalled();
});

test('a duplicate recorded during the head read does not trigger a send', async () => {
  const { handler, l1, provider, transactions, broadcastTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  provider.getBlockNumber.mockImplementation(async () => {
    transactions.findByPayloads.mockResolvedValue([event]);
    return 200;
  });
  expect(await handler.handle()).toBe(false);
  expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
  expect(broadcastTransaction).not.toHaveBeenCalled();
  expect(transactions.create).not.toHaveBeenCalled();
});

test('an unseen hash at the cursor still checks destination state', async () => {
  const { handler, l1, transactions, getMessageInfo, broadcastTransaction, provider } = setup();
  transactions.getLastProcessedBlock.mockResolvedValue(150);
  transactions.findByPayloads.mockResolvedValue([{ payload: wrapped('0x01') }]);
  l1.getEventsSinceBlock.mockResolvedValue([{ ...event, payload: wrapped('0x01') }, event]);
  getMessageInfo.mockResolvedValue([true]);
  expect(await handler.handle()).toBe(true);
  expect(provider.getBlockNumber).toHaveBeenCalledTimes(1);
  expect(getMessageInfo).toHaveBeenCalledTimes(1);
  expect(broadcastTransaction).not.toHaveBeenCalled();
});

test('does not send an unconfirmed event or advance the cursor on head failure', async () => {
  const { handler, l1, transactions, provider, broadcastTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValueOnce([{ ...event, blockNumber: 151 }]);
  expect(await handler.handle()).toBe(false);
  l1.getEventsSinceBlock.mockResolvedValueOnce([event]);
  provider.getBlockNumber.mockRejectedValue(new Error('offline'));
  await expect(handler.handle()).rejects.toThrow('offline');
  expect(broadcastTransaction).not.toHaveBeenCalled();
  expect(transactions.create).not.toHaveBeenCalled();
});

test('keeps the Via origin query bounded by its confirmed head', async () => {
  const { handler, l2 } = setup(BridgeOrigin.Via);
  expect(await handler.handle()).toBe(false);
  expect(l2.getEventsSinceBlock).toHaveBeenCalledWith(100, 194, 10, '');
});

test('saves the transaction hash before it sends', async () => {
  const { handler, l1, transactions, broadcastTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  transactions.create.mockImplementation(async () =>
    expect(broadcastTransaction).not.toHaveBeenCalled()
  );
  expect(await handler.handle()).toBe(true);
  expect(broadcastTransaction).toHaveBeenCalledWith('0x5161');
  expect(transactions.create).toHaveBeenCalledTimes(1);
});

test('sends nothing when the hash cannot be saved', async () => {
  const { handler, l1, transactions, broadcastTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  transactions.create.mockRejectedValue(new Error('Database Error'));
  expect(await handler.handle()).toBe(false);
  expect(broadcastTransaction).not.toHaveBeenCalled();
});

test('waits after a send error and keeps the row for the stale check', async () => {
  const { handler, l1, transactions, broadcastTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event, { ...event, payload: wrapped('0xcd') }]);
  broadcastTransaction.mockRejectedValue(new Error('Bridge Error'));
  expect(await handler.handle()).toBe(false);
  expect(broadcastTransaction).toHaveBeenCalledTimes(1);
  expect(transactions.create).toHaveBeenCalledTimes(1);
});

test.each([
  ['the transaction that the index has', { transactionHash: '0x0d' }, '0x0d'],
  ['the zero hash until the index has it', null, ethers.ZeroHash],
])('saves a message that was already delivered with %s', async (_case, execution, hash) => {
  const { handler, l1, transactions, getMessageInfo, broadcastTransaction, executions } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  getMessageInfo.mockResolvedValue([true]);
  executions.findByMessage.mockResolvedValue(execution);
  expect(await handler.handle()).toBe(true);
  // The manager knows the message without the sender around it.
  expect(getMessageInfo).toHaveBeenCalledWith(ethers.keccak256(message('0xab')));
  expect(executions.findByMessage).toHaveBeenCalledWith({
    nonce: 0xabn,
    vault: ethers.getAddress(vault),
    receiver: ethers.getAddress(receiver),
    shares: 2n ** 60n + 1n,
  });
  expect(transactions.create).toHaveBeenCalledWith(
    expect.objectContaining({ finalizedTransactionHash: hash, status: TransactionStatus.Pending })
  );
  expect(broadcastTransaction).not.toHaveBeenCalled();
});

test('sends nothing while the delivery check fails', async () => {
  const { handler, l1, transactions, getMessageInfo, broadcastTransaction } = setup();
  l1.getEventsSinceBlock.mockResolvedValue([event]);
  getMessageInfo.mockRejectedValue(new Error('offline'));
  expect(await handler.handle()).toBe(false);
  expect(transactions.create).not.toHaveBeenCalled();
  expect(broadcastTransaction).not.toHaveBeenCalled();
});

// Answers like the database: known messages are the ones with a saved row.
function store(transactions: any, saved: string[] = []) {
  const rows = saved.map((payload) => ({
    id: 1,
    payload,
    bridgeInitiatedTransactionHash: event.transactionHash,
    originBlockNumber: event.blockNumber,
  }));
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

describe('a known message from another transaction or block', () => {
  const moved = { ...event, id: 'b', transactionHash: '0x09', blockNumber: 158 };

  test('updates its row on Via and is not sent again', async () => {
    const { handler, l2, transactions, broadcastTransaction } = setup(BridgeOrigin.Via);
    store(transactions, [event.payload]);
    l2.getEventsSinceBlock.mockResolvedValue([moved]);
    expect(await handler.handle()).toBe(false);
    expect(transactions.updateOrigin).toHaveBeenCalledWith(1, moved);
    expect(broadcastTransaction).not.toHaveBeenCalled();
  });

  test('changes nothing on Ethereum, where the first search includes unconfirmed blocks', async () => {
    const { handler, l1, transactions } = setup(BridgeOrigin.Ethereum);
    store(transactions, [event.payload]);
    l1.getEventsSinceBlock.mockResolvedValue([moved]);
    expect(await handler.handle()).toBe(false);
    expect(transactions.updateOrigin).not.toHaveBeenCalled();
  });

  test('waits until an earlier new message is saved', async () => {
    const { handler, l2, transactions, getMessageInfo } = setup(BridgeOrigin.Via);
    store(transactions, [event.payload]);
    l2.getEventsSinceBlock.mockResolvedValue([{ ...event, payload: wrapped('0xcd') }, moved]);
    getMessageInfo.mockRejectedValueOnce(new Error('offline'));
    await handler.handle();
    expect(transactions.updateOrigin).not.toHaveBeenCalled();
    await handler.handle();
    await handler.handle();
    expect(transactions.updateOrigin).toHaveBeenCalledWith(1, moved);
  });
});
