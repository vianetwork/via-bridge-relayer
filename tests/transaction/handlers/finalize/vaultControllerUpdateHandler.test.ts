import logger from '../../../../src/utils/logger';
import { ethers } from 'ethers';
import { VaultControllerUpdateHandler } from '../../../../src/transaction/handlers/finalize/vaultControllerUpdateHandler';
import { BridgeOrigin } from '../../../../src/types/types';

jest.mock('../../../../src/utils/config', () => ({ appConfig: { transactionBatchSize: 10 } }));
jest.mock('ethers', () => {
  const actual = jest.requireActual('ethers');
  return { ...actual, ethers: { ...actual.ethers, Contract: jest.fn() } };
});

function setup() {
  const controller = new AbortController();
  const events = [1, 2, 3].map((id) => ({
    id: String(id),
    transactionHash: ethers.toBeHex(id, 32),
    blockNumber: 100,
    shares: String(9007199254740992n + BigInt(id)),
    vaultNonce: String(9007199254741002n + BigInt(id)),
    l1Vault: '0x' + '11'.repeat(20),
    receiver: '0x' + '22'.repeat(20),
  }));
  const hashes = [
    '0x1c05abb366454ada6faa808c9d7412823a5fab550e96cd76627e7ab15410c3a1',
    '0x653551d31b7bb8972797e5df4eb35839e472168210465658f812a3a31a2f89b2',
    '0x86b6959f2ae566a67fd0e99806b3d6709e275ab5afd8980e6ed92850eb99fa0c',
  ];
  const contract = {
    withdrawalInfo: jest.fn(async (hash: string) => ({
      batchNumber: hash === hashes[1] ? 7n : 0n,
    })),
    updateWithdrawalState: jest.fn(async () => ({
      hash: ethers.toBeHex(4, 32),
      wait: async () => ({ status: 1, blockNumber: 102 }),
    })),
  };
  (ethers.Contract as unknown as jest.Mock).mockReturnValue(contract);
  const transactions = {
    getFinalizedTransactionsWithL1BatchNumber: async () =>
      events.map((e) => ({
        id: Number(e.id),
        l1BatchNumber: 7,
        finalizedTransactionHash: e.transactionHash,
      })),
    linkToVaultControllerTransaction: jest.fn(),
    updateStatusBatch: jest.fn(),
  };
  const createTransaction = jest.fn().mockResolvedValue({ id: 42 });
  const handler = new VaultControllerUpdateHandler(
    transactions as any,
    {} as any,
    { getEventsByTransactionHashes: async () => events },
    {} as any,
    {} as any,
    { createTransaction } as any,
    {} as any,
    {} as any,
    BridgeOrigin.Via,
    {} as any,
    {} as any,
    controller.signal
  );
  jest.spyOn(handler as any, 'getL1Wallet').mockReturnValue({});
  return { handler, contract, transactions, createTransaction, hashes, controller };
}

test('draining stops further inclusion checks, writes and vault submissions', async () => {
  const { handler, controller, contract, transactions } = setup();
  const logError = jest.spyOn(logger, 'error');
  contract.withdrawalInfo.mockImplementationOnce(async () => {
    controller.abort();
    return { batchNumber: 7n };
  });
  expect(await handler.handle()).toBe(false);
  expect(contract.withdrawalInfo).toHaveBeenCalledTimes(1);
  expect(contract.updateWithdrawalState).not.toHaveBeenCalled();
  expect(transactions.updateStatusBatch).not.toHaveBeenCalled();
  expect(logError).not.toHaveBeenCalled();
});

test('the vault checks and submits the same exact hashes and excludes included shares', async () => {
  const { handler, contract, transactions, createTransaction, hashes } = setup();
  expect(await handler.handle()).toBe(true);
  expect(contract.withdrawalInfo.mock.calls.flat()).toEqual(hashes);
  expect(contract.updateWithdrawalState).toHaveBeenCalledWith(
    [hashes[0], hashes[2]],
    7,
    18014398509481988n
  );
  expect(createTransaction).toHaveBeenCalledWith(
    expect.objectContaining({ messageHashCount: 2, totalShares: '18014398509481988' })
  );
  expect(transactions.linkToVaultControllerTransaction).toHaveBeenCalledWith([1, 3], 42);
});
