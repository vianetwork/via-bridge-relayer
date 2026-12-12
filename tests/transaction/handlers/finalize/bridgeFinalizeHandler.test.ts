import { ethers } from 'ethers';
import { BridgeFinalizeHandler } from '../../../../src/transaction/handlers/finalize/bridgeFinalizeHandler';
import { BridgeOrigin } from '../../../../src/types/types';
import { TransactionStatus } from '../../../../src/entities/transactions.entity';
import logger from '../../../../src/utils/logger';

jest.mock('../../../../src/utils/config', () => ({
  appConfig: {
    ethStartingBlock: 90,
    viaStartingBlock: 80,
    ethWaitBlockConfirmations: 50,
    viaWaitBlockConfirmations: 2,
    transactionBatchSize: 2,
  },
}));
jest.mock('../../../../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  error: jest.fn(),
}));

const hash = (id: number) => ethers.toBeHex(id, 32);
const event = (id: number, blockNumber: number) => ({ transactionHash: hash(id), blockNumber });

function setup(ids: number[], origin = BridgeOrigin.Via) {
  const rows = ids.map((id) => ({
    id,
    origin,
    status: TransactionStatus.Pending,
    finalizedTransactionHash: hash(id),
    blockNumber: undefined as number | undefined,
  }));
  const events: ReturnType<typeof event>[] = [];
  const head = jest.fn().mockResolvedValue(201);
  const transactions = {
    pendingRelays: async (chain: BridgeOrigin, after: number, limit: number) =>
      rows
        .filter((r) => r.origin === chain && r.id > after && r.status === TransactionStatus.Pending)
        .slice(0, limit),
    finalizePending: jest.fn(async (chain: BridgeOrigin, txHash: string, block: number) => {
      const row = rows.find(
        (r) =>
          r.origin === chain &&
          r.status === TransactionStatus.Pending &&
          r.finalizedTransactionHash === txHash.toLowerCase()
      );
      if (!row) return false;
      Object.assign(row, { status: TransactionStatus.Finalized, blockNumber: block });
      return true;
    }),
  };
  const index = {
    getEventsByTransactionHashes: jest.fn(async (hashes: string[]) =>
      events.filter((e) => hashes.includes(e.transactionHash.toLowerCase()))
    ),
  };
  const handler = new BridgeFinalizeHandler(
    transactions as any,
    (origin === BridgeOrigin.Ethereum ? index : {}) as any,
    (origin === BridgeOrigin.Via ? index : {}) as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    {} as any,
    origin,
    {} as any,
    { getBlockNumber: head } as any
  );
  return { handler, rows, events, head, index, transactions };
}

test('unrelated executions cannot hide a deposit at the safe Via height', async () => {
  const { handler, events, rows, head } = setup([1, 2, 3, 4], BridgeOrigin.Ethereum);
  rows[2].status = TransactionStatus.Failed;
  events.push(
    event(1, 80),
    event(9, 101),
    event(8, 102),
    event(3, 155),
    event(4, 199),
    event(2, 200)
  );
  expect(await handler.handle()).toBe(true);
  expect(head).toHaveBeenCalledTimes(1);
  expect(rows.map((r) => r.blockNumber)).toEqual([undefined, undefined, undefined, 199]);
});

test('a failed deposit write remains eligible after another finalizes at the same height', async () => {
  const { handler, events, rows, transactions } = setup([1, 2], BridgeOrigin.Ethereum);
  events.push(event(1, 150), event(2, 150));
  transactions.finalizePending.mockRejectedValueOnce(new Error());
  expect(await handler.handle()).toBe(true);
  expect(rows.map((r) => r.blockNumber)).toEqual([undefined, 150]);
  expect(await handler.handle()).toBe(true);
  expect(rows.map((r) => r.blockNumber)).toEqual([150, 150]);
});

test.each([[], [1, 3, 7, 8]])(
  'no indexed match needs no Ethereum head, case %#',
  async (...ids) => {
    const { handler, events, head } = setup(ids);
    events.push(event(999, 150));
    expect(await handler.handle()).toBe(false);
    expect(head).not.toHaveBeenCalled();
  }
);

test('rejects unrequested hashes and executions at or below the exclusive start before reading a head', async () => {
  const { handler, head, index, rows } = setup([1, 2]);
  index.getEventsByTransactionHashes.mockResolvedValue([event(9, 144), event(1, 89), event(2, 90)]);
  expect(await handler.handle()).toBe(false);
  expect(head).not.toHaveBeenCalled();
  expect(rows.map((r) => r.status)).toEqual([TransactionStatus.Pending, TransactionStatus.Pending]);
});

test('pages past unmatched and immature rows and confirms same-block ties at exactly the depth', async () => {
  const { handler, events, head, rows } = setup([1, 4, 9, 10, 11, 12, 14]);
  events.push(event(9, 152), event(11, 151), event(12, 151));
  expect(await handler.handle()).toBe(true);
  expect(head).toHaveBeenCalledTimes(1);
  expect(rows.filter((r) => r.status === TransactionStatus.Finalized).map((r) => r.id)).toEqual([
    11, 12,
  ]);
  events.push(event(1, 149));
  expect(await handler.handle()).toBe(true);
  expect(rows[0].blockNumber).toBe(149);
});

test.each([BridgeOrigin.Via, BridgeOrigin.Ethereum])(
  'a removed match cannot finalize from the probe or starve a later page for origin %i',
  async (origin) => {
    const { handler, events, head, rows } = setup([1, 3, 7], origin);
    events.push(event(1, 140), event(7, 144));
    head.mockImplementation(async () => {
      events.shift();
      return 201;
    });
    expect(await handler.handle()).toBe(true);
    expect(rows.map((r) => r.blockNumber)).toEqual([undefined, undefined, 144]);
    expect(head).toHaveBeenCalledTimes(1);
  }
);

test('a rechecked execution above depth and a row changed during the head read both stay untouched', async () => {
  const { handler, events, head, rows } = setup([1, 2]);
  events.push(event(1, 150), event(2, 151));
  head.mockImplementation(async () => {
    events[0].blockNumber = 152;
    rows[1].status = TransactionStatus.Failed;
    return 201;
  });
  expect(await handler.handle()).toBe(false);
  expect(rows.map((r) => r.status)).toEqual([TransactionStatus.Pending, TransactionStatus.Failed]);
});

test('a failed 150 write remains recoverable after 151 advances to VaultUpdated', async () => {
  const { handler, transactions, events, rows } = setup([1, 2]);
  events.push(event(1, 150), event(2, 151));
  transactions.finalizePending.mockRejectedValueOnce({
    code: 'SERVER_ERROR',
    response: { statusCode: 503, body: 'marker' },
    message: 'marker',
  });
  expect(await handler.handle()).toBe(false);
  expect(logger.error).toHaveBeenCalledWith('Could not finalize pending transaction', {
    origin: BridgeOrigin.Via,
    finalizedTxHash: '0x' + '00'.repeat(31) + '01',
    blockNumber: 150,
    code: 'SERVER_ERROR',
    statusCode: 503,
  });
  rows[1].blockNumber = 151;
  rows[1].status = TransactionStatus.VaultUpdated;
  expect(await handler.handle()).toBe(true);
  expect(rows[0]).toMatchObject({ status: TransactionStatus.Finalized, blockNumber: 150 });
  expect(rows[1].status).toBe(TransactionStatus.VaultUpdated);
});

test('a later Pending row is eligible when an older page has only a stale match', async () => {
  const { handler, events, head, rows } = setup([1, 2, 3]);
  events.push(event(1, 144), event(3, 145));
  head.mockImplementation(async () => {
    rows[0].status = TransactionStatus.Failed;
    return 201;
  });
  expect(await handler.handle()).toBe(true);
  expect(rows[2].blockNumber).toBe(145);
});
