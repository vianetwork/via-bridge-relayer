import { ethers } from 'ethers';
import { L1BatchFinalizedHandler } from '../../../../src/transaction/handlers/finalize/l1BatchFinalizedHandler';
import { TransactionStatus } from '../../../../src/entities/transactions.entity';
import { BridgeOrigin } from '../../../../src/types/types';

jest.mock('../../../../src/utils/config', () => ({ appConfig: { transactionBatchSize: 10 } }));
jest.mock('../../../../src/utils/logger', () => ({
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
}));

const viaBridge = '0x00000000000000000000000000000000000000aB';
const log = (payload: string, address = viaBridge.toLowerCase(), event = 'MessageSent(bytes)') => ({
  address,
  topics: [ethers.id(event)],
  data: ethers.AbiCoder.defaultAbiCoder().encode(['bytes'], [payload]),
});
const row = {
  id: 7,
  bridgeInitiatedTransactionHash: '0x01',
  payload: '0xab',
  l1BatchNumber: 5,
  originBlockNumber: 40,
};

function setup(
  receipt: unknown,
  executeTxHash: string | null = '0x' + '11'.repeat(32),
  rows: unknown[] = [row]
) {
  const transactions = {
    getFinalizedTransactionsForL1BatchCheck: jest.fn().mockResolvedValue(rows),
    updateStatusByL1BatchNumber: jest.fn(),
    updateStatusBatch: jest.fn(),
    updateL1BatchNumber: jest.fn(),
  };
  const via = {
    send: jest.fn().mockResolvedValue({ executeTxHash }),
    getTransactionReceipt: jest.fn().mockResolvedValue(receipt),
  };
  const unused = {} as any;
  const handler = new L1BatchFinalizedHandler(
    transactions as any,
    unused,
    unused,
    unused,
    unused,
    unused,
    unused,
    { viaBridge } as any,
    BridgeOrigin.Via,
    via as any,
    unused
  );
  return { handler, transactions };
}

test('a withdrawal that is still in its final batch becomes payable', async () => {
  const { handler, transactions } = setup({
    status: 1,
    blockNumber: 40,
    l1BatchNumber: 5,
    logs: [log('0xcd'), log('0xab')],
  });
  expect(await handler.handle()).toBe(true);
  expect(transactions.updateStatusBatch).toHaveBeenCalledWith(
    [7],
    TransactionStatus.L1BatchFinalized
  );
  expect(transactions.updateL1BatchNumber).not.toHaveBeenCalled();
});

test.each([
  ['was removed', null],
  ['failed when it ran again', { status: 0, blockNumber: 40, l1BatchNumber: 5, logs: [] }],
  ['moved to another batch', { status: 1, blockNumber: 40, l1BatchNumber: 6, logs: [log('0xab')] }],
  [
    'moved to a block that the index does not show yet',
    { status: 1, blockNumber: 38, l1BatchNumber: 5, logs: [log('0xab')] },
  ],
  [
    'now sends another message',
    { status: 1, blockNumber: 40, l1BatchNumber: 5, logs: [log('0xcd')] },
  ],
  [
    'is only copied by another contract',
    { status: 1, blockNumber: 40, l1BatchNumber: 5, logs: [log('0xab', '0x01')] },
  ],
  [
    'is now only received',
    { status: 1, l1BatchNumber: 5, logs: [log('0xab', undefined, 'MessageReceived(bytes)')] },
  ],
])('a withdrawal that %s after a rollback is not payable', async (_case, receipt) => {
  const { handler, transactions } = setup(receipt);
  expect(await handler.handle()).toBe(false);
  expect(transactions.updateStatusBatch).not.toHaveBeenCalled();
  expect(transactions.updateStatusByL1BatchNumber).not.toHaveBeenCalled();
  expect(transactions.updateL1BatchNumber).toHaveBeenCalledWith(7, null);
});

test('nothing changes before the batch is final', async () => {
  const { handler, transactions } = setup(
    { status: 1, blockNumber: 40, l1BatchNumber: 5, logs: [log('0xab')] },
    null
  );
  expect(await handler.handle()).toBe(false);
  expect(transactions.updateStatusBatch).not.toHaveBeenCalled();
  expect(transactions.updateL1BatchNumber).not.toHaveBeenCalled();
});

test('an old row without a payload does not hold up its batch', async () => {
  const old = { ...row, id: 8, payload: null };
  const receipt = { status: 1, blockNumber: 40, l1BatchNumber: 5, logs: [log('0xab')] };
  const { handler, transactions } = setup(receipt, undefined, [old, row]);
  expect(await handler.handle()).toBe(true);
  expect(transactions.updateStatusBatch).toHaveBeenCalledWith(
    [8, 7],
    TransactionStatus.L1BatchFinalized
  );
});

test('an old row without a payload is not payable when its transaction sends nothing', async () => {
  const receipt = { status: 1, blockNumber: 40, l1BatchNumber: 5, logs: [log('0xab', '0x01')] };
  const { handler, transactions } = setup(receipt, undefined, [{ ...row, payload: null }]);
  expect(await handler.handle()).toBe(false);
  expect(transactions.updateStatusBatch).not.toHaveBeenCalled();
});
