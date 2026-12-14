import { In, MoreThan, Repository } from 'typeorm';
import { TransactionRepository } from '../../src/database/transaction.repository';
import { Transaction, TransactionStatus } from '../../src/entities/transactions.entity';
import { BridgeOrigin } from '../../src/types/types';

const row = {
  bridgeInitiatedTransactionHash: '0x' + 'ab'.repeat(32),
  finalizedTransactionHash: '0x' + 'cd'.repeat(32),
  origin: BridgeOrigin.Via,
  originBlockNumber: 150,
  status: TransactionStatus.Pending,
  eventType: 'WithdrawalSent',
  subgraphId: 'message',
  payload: '0x12',
} as const;

function setup() {
  const repository = new TransactionRepository();
  const manager = { existsBy: jest.fn(), insert: jest.fn() };
  const transaction = jest.fn(async (_level, run) => run(manager));
  const update = jest.fn().mockResolvedValue({ affected: 1 });
  const remove = jest.fn().mockResolvedValue({ affected: 1 });
  const find = jest.fn().mockResolvedValue([row]);
  jest.spyOn(repository, 'getRepository').mockReturnValue({
    manager: { transaction },
    update,
    delete: remove,
    find,
  } as unknown as Repository<Transaction>);
  return { repository, manager, transaction, update, remove, find };
}

test('the claim rechecks and inserts the whole pending attempt in one serializable transaction', async () => {
  const { repository, manager, transaction } = setup();
  manager.existsBy.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  expect(await repository.claim(row)).toBe(true);
  expect(await repository.claim(row)).toBe(false);
  expect(transaction).toHaveBeenCalledWith('SERIALIZABLE', expect.any(Function));
  expect(manager.existsBy).toHaveBeenCalledWith(Transaction, {
    bridgeInitiatedTransactionHash: row.bridgeInitiatedTransactionHash,
  });
  expect(manager.insert).toHaveBeenCalledWith(Transaction, row);
  expect(manager.insert).toHaveBeenCalledTimes(1);
});

test('a failed commit never reports a successful claim', async () => {
  const { repository, transaction } = setup();
  transaction.mockImplementationOnce(async (level, run) => {
    await run({ existsBy: async () => false, insert: jest.fn() });
    throw new Error('serialization failure');
  });
  await expect(repository.claim(row)).rejects.toThrow('serialization failure');
});

test('a discovery page loads only matching source hashes', async () => {
  const { repository, find } = setup();
  find.mockResolvedValueOnce([{ bridgeInitiatedTransactionHash: '0x' + 'aB'.repeat(32) }]);
  const hashes = [row.bridgeInitiatedTransactionHash, row.finalizedTransactionHash];
  expect(await repository.knownHashes(hashes)).toEqual(new Set([hashes[0]]));
  expect(find).toHaveBeenCalledWith({
    select: { bridgeInitiatedTransactionHash: true },
    where: { bridgeInitiatedTransactionHash: In(hashes) },
  });
});

test('releasing a rejected broadcast matches both hashes and only a still Pending row', async () => {
  const { repository, remove } = setup();
  const { bridgeInitiatedTransactionHash, finalizedTransactionHash } = row;
  await repository.releasePending(bridgeInitiatedTransactionHash, finalizedTransactionHash);
  expect(remove).toHaveBeenCalledWith({
    bridgeInitiatedTransactionHash,
    finalizedTransactionHash,
    status: TransactionStatus.Pending,
  });
});

test.each([BridgeOrigin.Via, BridgeOrigin.Ethereum])(
  'pending rows for origin %i start after the last ID',
  async (origin) => {
    const { repository, find } = setup();
    await repository.pendingRelays(origin, 50, 10);
    expect(find).toHaveBeenCalledWith({
      where: { origin, status: TransactionStatus.Pending, id: MoreThan(50) },
      select: { id: true, finalizedTransactionHash: true },
      order: { id: 'ASC' },
      take: 10,
    });
  }
);

test('the finalizer and receipt worker each update only rows that are still pending', async () => {
  const { repository, update } = setup();
  expect(await repository.finalizePending(row.origin, row.finalizedTransactionHash, 151)).toBe(
    true
  );
  expect(update).toHaveBeenCalledWith(
    {
      origin: row.origin,
      finalizedTransactionHash: row.finalizedTransactionHash,
      status: TransactionStatus.Pending,
    },
    { status: TransactionStatus.Finalized, blockNumber: 151 }
  );
  update.mockResolvedValueOnce({ affected: 0 });
  expect(await repository.updateStalePending(4, TransactionStatus.Failed)).toBe(false);
  expect(update).toHaveBeenLastCalledWith(
    { id: 4, status: TransactionStatus.Pending },
    { status: TransactionStatus.Failed, blockNumber: undefined }
  );
});
