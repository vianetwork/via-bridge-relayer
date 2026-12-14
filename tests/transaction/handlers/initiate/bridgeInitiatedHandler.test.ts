import { ethers } from 'ethers';
import { types } from 'via-ethers';
import { BridgeInitiatedHandler } from '../../../../src/transaction/handlers/initiate/bridgeInitiatedHandler';
import { BridgeOrigin } from '../../../../src/types/types';
import { Transaction, TransactionStatus } from '../../../../src/entities/transactions.entity';
import logger from '../../../../src/utils/logger';

jest.mock('../../../../src/utils/config', () => ({
  appConfig: {
    relayerPrivateKey: process.env.RELAYER_PRIVATE_KEY,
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

function event(index: number, blockNumber = 150) {
  const transactionHash = ethers.toBeHex(index, 32);
  return {
    id: transactionHash + '00000000',
    transactionHash,
    payload: ethers.toBeHex(index),
    blockNumber,
  };
}

const delivered = (status: boolean) =>
  ethers.AbiCoder.defaultAbiCoder().encode(['bool', 'address'], [status, ethers.ZeroAddress]);

function setup(origin = BridgeOrigin.Ethereum, shutdown?: AbortSignal) {
  const events = [event(1)];
  const recorded = new Set<string>();
  const rows: Transaction[] = [];
  const sent: { hash: string | null; nonce: number; recorded: boolean }[] = [];
  const source = { getBlockNumber: jest.fn().mockResolvedValue(201) };
  const index = {
    getEventsSinceBlock: jest.fn(async (block, max, limit, after = '') =>
      events
        .filter(
          (e) =>
            (e.blockNumber > block || (e.blockNumber === block && e.id > after)) &&
            e.blockNumber <= max
        )
        .slice(0, limit)
    ),
  };
  const transactions = {
    getLastProcessedBlock: async () => Math.max(150, ...rows.map((r) => r.originBlockNumber ?? 0)),
    knownHashes: async () => new Set(recorded),
    claim: jest.fn(async (row: Transaction) => {
      if (recorded.has(row.bridgeInitiatedTransactionHash)) return false;
      recorded.add(row.bridgeInitiatedTransactionHash);
      rows.push(row);
      return true;
    }),
    releasePending: async (sourceHash: string, hash: string) => {
      const index = rows.findIndex(
        (row) =>
          row.bridgeInitiatedTransactionHash === sourceHash &&
          row.finalizedTransactionHash === hash &&
          row.status === TransactionStatus.Pending
      );
      if (index < 0) return;
      rows.splice(index, 1);
      recorded.delete(sourceHash);
    },
  };
  const destination = {
    getNetwork: async () => ({ chainId: 270n }),
    getTransactionCount: jest.fn().mockResolvedValue(4),
    send: jest.fn(async () => ethers.toQuantity(4 + sent.length)),
    estimateGas: async () => 100000n,
    getFeeData: async () => new ethers.FeeData(12n, 20n, 2n),
    estimateFee: async () => ({
      gasLimit: 100000n,
      maxFeePerGas: 20n,
      maxPriorityFeePerGas: 2n,
      gasPerPubdataLimit: 800n,
    }),
    call: jest.fn().mockResolvedValue(delivered(false)),
    broadcastTransaction: jest.fn(async (signed: string) => {
      const tx =
        origin === BridgeOrigin.Ethereum
          ? types.Transaction.from(signed)
          : ethers.Transaction.from(signed);
      sent.push({
        hash: tx.hash,
        nonce: tx.nonce,
        recorded: rows.some((r) => r.finalizedTransactionHash === tx.hash),
      });
      return { hash: tx.hash };
    }),
  };
  const addresses = {
    ethereumBridge: '0x' + '11'.repeat(20),
    viaBridge: '0x' + '22'.repeat(20),
    l1BridgeMessageManager: '0x' + '33'.repeat(20),
    l2BridgeMessageManager: '0x' + '44'.repeat(20),
  };
  const handler = new BridgeInitiatedHandler(
    transactions as any,
    {} as any,
    {} as any,
    index as any,
    index as any,
    {} as any,
    {} as any,
    addresses,
    origin,
    source as any,
    destination as any,
    shutdown
  );
  return { handler, source, destination, transactions, events, recorded, rows, sent, index };
}

test('empty and entirely known pages need no Ethereum RPC, even at an exact page boundary', async () => {
  const { handler, events, source, destination, recorded } = setup();
  events.length = 0;
  expect(await handler.handle()).toBe(false);
  for (let i = 1; i <= 20; i++) {
    events.push(event(i));
    recorded.add(event(i).transactionHash);
  }
  expect(await handler.handle()).toBe(false);
  expect(source.getBlockNumber).not.toHaveBeenCalled();
  expect(destination.call).not.toHaveBeenCalled();
});

test.each([BridgeOrigin.Ethereum, BridgeOrigin.Via])(
  'origin %i passes a full known block, including a tie and a smaller ID in the next block',
  async (origin) => {
    const { handler, events, source, recorded, rows, sent } = setup(origin);
    events.length = 0;
    for (let i = 2; i < 12; i++) {
      events.push(event(i));
      recorded.add(event(i).transactionHash);
    }
    events.push(event(12), event(1, 151), event(14, 196));
    expect(await handler.handle()).toBe(true);
    expect(rows.map((r) => r.subgraphId)).toEqual([event(12).id, event(1).id]);
    expect(sent.map((t) => t.nonce)).toEqual([4, 5]);
    expect(source.getBlockNumber).toHaveBeenCalledTimes(1);
  }
);

test('the confirmed scan starts over after a head read, including earlier IDs at the cursor', async () => {
  const { handler, events, source, recorded, rows } = setup();
  events.length = 0;
  for (let i = 2; i <= 12; i++) events.push(event(i));
  for (const e of events.slice(0, 10)) recorded.add(e.transactionHash);
  source.getBlockNumber.mockImplementation(async () => {
    events.pop();
    events.unshift(event(1));
    return 200;
  });
  expect(await handler.handle()).toBe(true);
  expect(rows.map((r) => r.subgraphId)).toEqual([event(1).id]);
});

test('removed, immature or concurrently recorded events cannot be sent from a probe', async () => {
  const { handler, events, source, recorded, destination, rows } = setup();
  events.push(event(2), event(3, 152));
  source.getBlockNumber.mockImplementation(async () => {
    events.shift();
    recorded.add(event(2).transactionHash);
    return 201;
  });
  expect(await handler.handle()).toBe(false);
  expect(destination.call).not.toHaveBeenCalled();
  expect(rows).toHaveLength(0);
});

test('a failed head read does not submit or move the cursor', async () => {
  const { handler, source, sent, rows } = setup();
  source.getBlockNumber.mockRejectedValue(new Error('offline'));
  await expect(handler.handle()).rejects.toThrow('offline');
  expect(sent).toHaveLength(0);
  expect(rows).toHaveLength(0);
});

test('a delivered page does not hide the next confirmed candidate', async () => {
  const { handler, events, destination, rows } = setup();
  for (let i = 2; i <= 11; i++) events.push(event(i));
  for (let i = 0; i < 10; i++) destination.call.mockResolvedValueOnce(delivered(true));
  expect(await handler.handle()).toBe(true);
  expect(rows.map((r) => r.subgraphId)).toEqual([event(11).id]);
});

test('unknown destination state defers the page until a later successful check', async () => {
  const { handler, destination, sent, rows } = setup();
  destination.call.mockRejectedValueOnce(new Error('unavailable'));
  expect(await handler.handle()).toBe(false);
  expect(rows).toHaveLength(0);
  expect(sent).toHaveLength(0);
  expect(await handler.handle()).toBe(true);
  expect(sent).toHaveLength(1);
});

test('a failed insert sends nothing and allows a later clean attempt', async () => {
  const { handler, transactions, sent, rows } = setup();
  transactions.claim.mockRejectedValueOnce(new Error('insert failed'));
  expect(await handler.handle()).toBe(false);
  expect(sent).toHaveLength(0);
  expect(await handler.handle()).toBe(true);
  expect(rows).toHaveLength(1);
  expect(sent).toHaveLength(1);
});

test.each([BridgeOrigin.Ethereum, BridgeOrigin.Via])(
  'origin %i persists the signed hash before broadcast and never resends on another pass',
  async (origin) => {
    const { handler, destination, sent, rows } = setup(origin);
    expect(await handler.handle()).toBe(true);
    expect(await handler.handle()).toBe(false);
    expect(sent).toHaveLength(1);
    expect(sent[0].recorded).toBe(true);
    expect(rows).toMatchObject([
      {
        bridgeInitiatedTransactionHash: event(1).transactionHash,
        finalizedTransactionHash: sent[0].hash,
        origin,
        payload: event(1).payload,
        status: TransactionStatus.Pending,
      },
    ]);
    expect(destination.call).toHaveBeenCalledTimes(1);
  }
);

test('a first low-balance rejection on Ethereum allows the next poll to retry', async () => {
  const origin = BridgeOrigin.Via;
  const { handler, destination, rows, sent } = setup(origin);
  destination.broadcastTransaction.mockRejectedValueOnce({
    code: 'INSUFFICIENT_FUNDS',
    message: 'marker',
  });
  expect(await handler.handle()).toBe(false);
  expect(rows).toHaveLength(0);
  expect(logger.error).toHaveBeenCalledWith('Relay deferred', {
    code: 'INSUFFICIENT_FUNDS',
    bridgeTxHash: event(1).transactionHash,
    origin,
  });
  expect(await handler.handle()).toBe(true);
  expect(await handler.handle()).toBe(false);
  expect(destination.call).toHaveBeenCalledTimes(2);
  expect(sent).toHaveLength(1);
  expect(rows).toMatchObject([
    { status: TransactionStatus.Pending, finalizedTransactionHash: sent[0].hash },
  ]);
});

test('a rejected relay stops the page before a later block can advance discovery', async () => {
  const { handler, destination, events, rows, sent } = setup(BridgeOrigin.Via);
  events.push(event(2, 151));
  destination.broadcastTransaction.mockRejectedValueOnce({ code: 'INSUFFICIENT_FUNDS' });
  expect(await handler.handle()).toBe(false);
  expect(sent).toHaveLength(0);
  expect(rows).toHaveLength(0);
  expect(await handler.handle()).toBe(true);
  expect(rows.map((row) => row.originBlockNumber)).toEqual([150, 151]);
});

test('a failed release retains the Pending hash and reports both failures', async () => {
  const { handler, transactions, destination, rows } = setup(BridgeOrigin.Via);
  destination.broadcastTransaction.mockRejectedValueOnce({ code: 'INSUFFICIENT_FUNDS' });
  jest.spyOn(transactions, 'releasePending').mockRejectedValueOnce(new Error('marker'));
  expect(await handler.handle()).toBe(false);
  expect(await handler.handle()).toBe(false);
  expect(destination.broadcastTransaction).toHaveBeenCalledTimes(1);
  expect(rows).toMatchObject([{ status: TransactionStatus.Pending }]);
  expect(logger.error).toHaveBeenCalledWith('Could not release rejected relay', {
    code: 'UNKNOWN_ERROR',
    finalizedTxHash: rows[0].finalizedTransactionHash,
  });
  expect(logger.error).toHaveBeenCalledWith(
    'Relay deferred',
    expect.objectContaining({ code: 'INSUFFICIENT_FUNDS' })
  );
});

test.each([
  new Error('timeout'),
  { code: 'TIMEOUT' },
  { code: 'NETWORK_ERROR' },
  { code: 'UNKNOWN_ERROR', message: 'already known' },
  { code: 'NONCE_EXPIRED', attempt: 2 },
  { code: 'REPLACEMENT_UNDERPRICED' },
  { message: 'insufficient funds' },
  { code: 3, message: 'insufficient funds for gas + value. balance: 0, fee: 1, value: 0' },
  { code: -32000, message: 'insufficient funds for gas * price + value' },
])(
  'an uncertain Via broadcast retains the Pending hash without a second send, case %#',
  async (error) => {
    const { handler, destination, rows } = setup();
    destination.broadcastTransaction.mockRejectedValueOnce(error);
    expect(await handler.handle()).toBe(false);
    expect(await handler.handle()).toBe(false);
    expect(destination.broadcastTransaction).toHaveBeenCalledTimes(1);
    expect(rows).toMatchObject([
      {
        status: TransactionStatus.Pending,
        finalizedTransactionHash: expect.stringMatching(/^0x[\da-f]{64}$/),
      },
    ]);
  }
);

test('a competing claim cannot broadcast even if its preliminary lookup was stale', async () => {
  const { handler, transactions, sent } = setup();
  transactions.claim.mockResolvedValueOnce(false);
  expect(await handler.handle()).toBe(false);
  expect(sent).toHaveLength(0);
});

test('a stale index response cannot bypass the safe height after a head read', async () => {
  const { handler, index, sent, rows } = setup();
  index.getEventsSinceBlock.mockResolvedValue([event(1, 152)]);
  await expect(handler.handle()).rejects.toThrow('Invalid message page');
  expect(sent).toHaveLength(0);
  expect(rows).toHaveLength(0);
});

test('a repeated page cannot keep polling forever or skip the cursor', async () => {
  const { handler, index, recorded, sent } = setup();
  const page = Array.from({ length: 10 }, (_, i) => event(i + 1));
  page.forEach((row) => recorded.add(row.transactionHash));
  index.getEventsSinceBlock.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
  await expect(handler.handle()).rejects.toThrow('Invalid message page');
  expect(sent).toHaveLength(0);
});

test('a lost second response defers the rest of the batch and leaves both attempts recorded', async () => {
  const { handler, destination, events, rows } = setup();
  events.push(event(2), event(3));
  const broadcast = destination.broadcastTransaction.getMockImplementation()!;
  destination.broadcastTransaction
    .mockImplementationOnce(broadcast)
    .mockRejectedValueOnce(new Error('timeout'));
  expect(await handler.handle()).toBe(false);
  expect(rows.map((row) => row.subgraphId)).toEqual([event(1).id, event(2).id]);
  expect(await handler.handle()).toBe(true);
  expect(destination.broadcastTransaction).toHaveBeenCalledTimes(3);
  expect(rows.map((row) => row.subgraphId)).toEqual(events.map((e) => e.id));
});

test('a drain during discovery prevents a new relay claim and send', async () => {
  const controller = new AbortController();
  const { handler, destination, transactions, sent } = setup(BridgeOrigin.Via, controller.signal);
  destination.call.mockImplementationOnce(async () => {
    controller.abort();
    return delivered(false);
  });
  expect(await handler.handle()).toBe(false);
  expect(transactions.claim).not.toHaveBeenCalled();
  expect(sent).toHaveLength(0);
  expect(logger.error).not.toHaveBeenCalled();
});
