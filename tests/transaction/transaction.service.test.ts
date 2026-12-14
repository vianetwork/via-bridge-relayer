import { VaultControllerUpdateHandler } from '../../src/transaction/handlers/finalize/vaultControllerUpdateHandler';
import { GlobalHandler } from '../../src/transaction/handlers/globalHandler';
import { TransactionService } from '../../src/transaction/transaction.service';
import { TransactionWorker } from '../../src/transaction/transaction.worker';
import { BridgeOrigin } from '../../src/types/types';
import logger from '../../src/utils/logger';

jest.mock('../../src/transaction/transaction.worker');
jest.mock('../../src/utils/logger', () => ({
  error: jest.fn(),
  debug: jest.fn(),
  warn: jest.fn(),
}));
jest.mock('../../src/utils/config', () => ({
  appConfig: {
    relayerPrivateKey: process.env.RELAYER_PRIVATE_KEY,
    ethStartingBlock: 90,
    viaStartingBlock: 80,
    transactionBatchSize: 10,
    ethWaitBlockConfirmations: 12,
    viaWaitBlockConfirmations: 6,
    pendingTxTimeoutMinutes: 45,
    shutdownTimeout: 30_000,
  },
}));

function setup() {
  const empty = () => jest.fn().mockResolvedValue([]);
  const eth = { getBlockNumber: jest.fn() };
  const via = { getBlockNumber: jest.fn().mockResolvedValue(120) };
  const relays = {
    getLastProcessedBlock: jest.fn().mockResolvedValue(0),
    knownHashes: jest.fn().mockResolvedValue(new Set()),
    pendingRelays: empty(),
    getStalePendingTransactions: empty(),
    getFinalizedTransactionsWithoutL1BatchNumber: empty(),
    getFinalizedTransactionsForL1BatchCheck: empty(),
    getFinalizedTransactionsWithL1BatchNumber: empty(),
  };
  const vault = { getPendingTransactions: empty(), getStalePendingTransactions: empty() };
  const l1 = { getEventsSinceBlock: empty() };
  const l2 = { getEventsSinceBlock: empty() };
  const service = new TransactionService(
    eth as any,
    via as any,
    {} as any,
    relays as any,
    {} as any,
    {} as any,
    l1 as any,
    l2 as any,
    vault as any,
    {} as any,
    5000
  );
  for (const worker of jest.mocked(TransactionWorker).mock.instances) {
    jest.mocked(worker.stop).mockResolvedValue(undefined);
  }
  return {
    service,
    workers: jest.mocked(TransactionWorker).mock,
    eth,
    via,
    relays,
    vault,
    l1,
    l2,
  };
}

test('the ten workers poll the correct chains and queues without an idle Ethereum head', async () => {
  const { service, workers, eth, via, relays, vault, l1, l2 } = setup();
  await service.startWorkers();
  expect(workers.calls).toHaveLength(10);
  for (const worker of workers.instances) expect(worker.start).toHaveBeenCalledTimes(1);
  for (const [processor, interval] of workers.calls) {
    expect(interval).toBe(5000);
    expect(await processor.processNextBatch()).toBe(false);
  }
  expect(logger.error).not.toHaveBeenCalled();
  expect(eth.getBlockNumber).not.toHaveBeenCalled();
  expect(via.getBlockNumber).toHaveBeenCalledTimes(1);
  expect(l1.getEventsSinceBlock).toHaveBeenCalledWith(90, Number.MAX_SAFE_INTEGER, 10, '');
  expect(l2.getEventsSinceBlock).toHaveBeenCalledWith(80, 114, 10, '');
  expect(relays.pendingRelays.mock.calls).toEqual([
    [BridgeOrigin.Ethereum, 0, 10],
    [BridgeOrigin.Via, 0, 10],
  ]);
  expect(relays.getStalePendingTransactions.mock.calls).toEqual([
    [BridgeOrigin.Ethereum, 45, 10],
    [BridgeOrigin.Via, 45, 10],
  ]);
  expect(relays.getFinalizedTransactionsWithoutL1BatchNumber).toHaveBeenCalledWith(
    BridgeOrigin.Via,
    10
  );
  expect(relays.getFinalizedTransactionsForL1BatchCheck).toHaveBeenCalledWith(BridgeOrigin.Via, 10);
  expect(relays.getFinalizedTransactionsWithL1BatchNumber).toHaveBeenCalledWith(
    BridgeOrigin.Via,
    10
  );
  expect(vault.getPendingTransactions).toHaveBeenCalledWith(10);
  expect(vault.getStalePendingTransactions).toHaveBeenCalledWith(45, 10);
});

test.each(['finishes', 'stalls'])(
  'shutdown waits up to 30 seconds for a worker that %s',
  async (outcome) => {
    jest.useFakeTimers();
    try {
      const { service, workers } = setup();
      service.startWorkers();
      let finish!: () => void;
      const inFlight = new Promise<void>((resolve) => {
        finish = resolve;
      });
      jest.mocked(workers.instances[0].stop).mockReturnValueOnce(inFlight);
      const close = jest.fn();
      void service.stopWorkers().then(close);
      for (const worker of workers.instances) expect(worker.stop).toHaveBeenCalledTimes(1);
      await jest.advanceTimersByTimeAsync(0);
      expect(close).not.toHaveBeenCalled();
      if (outcome === 'finishes') finish();
      await jest.advanceTimersByTimeAsync(29_999);
      expect(close).toHaveBeenCalledTimes(outcome === 'finishes' ? 1 : 0);
      expect(logger.warn).not.toHaveBeenCalled();
      await jest.advanceTimersByTimeAsync(1);
      expect(close).toHaveBeenCalledTimes(1);
      if (outcome === 'stalls') {
        expect(logger.warn).toHaveBeenCalledWith(expect.any(String), { timeoutMs: 30_000 });
      } else {
        expect(logger.warn).not.toHaveBeenCalled();
      }
    } finally {
      jest.useRealTimers();
    }
  }
);

test('a provider exception at the worker boundary keeps its known code and drops remote metadata', async () => {
  const { workers, relays } = setup();
  relays.getLastProcessedBlock.mockRejectedValueOnce(
    Object.assign(new Error('marker'), {
      code: 'NETWORK_ERROR',
      response: { statusCode: 503, body: 'markerBody' },
    })
  );
  expect(await workers.calls[0][0].processNextBatch()).toBe(false);
  expect(logger.error).toHaveBeenCalledWith('Worker deferred batch', {
    handler: 'BridgeInitiatedHandler',
    origin: 'Ethereum',
    code: 'NETWORK_ERROR',
    statusCode: 503,
  });
});

test('shutdown keeps draining the other workers after one fails to stop', async () => {
  const { service, workers } = setup();
  service.startWorkers();
  let finish!: () => void;
  jest.mocked(workers.instances[0].stop).mockRejectedValueOnce(new Error('worker failed'));
  jest.mocked(workers.instances[1].stop).mockReturnValueOnce(
    new Promise<void>((resolve) => {
      finish = resolve;
    })
  );
  const settled = jest.fn();
  void service.stopWorkers().then(settled, settled);
  await new Promise(setImmediate);
  expect(settled).not.toHaveBeenCalled();
  finish();
  await new Promise(setImmediate);
  expect(settled).toHaveBeenCalledWith(false);
});

test('shutdown honours a configured deadline', async () => {
  jest.useFakeTimers();
  const config = jest.requireMock('../../src/utils/config').appConfig;
  config.shutdownTimeout = 10_000;
  try {
    const { service, workers } = setup();
    service.startWorkers();
    jest.mocked(workers.instances[0].stop).mockReturnValueOnce(new Promise<void>(() => {}));
    const settled = jest.fn();
    void service.stopWorkers().then(settled);
    await jest.advanceTimersByTimeAsync(9_999);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(false);
  } finally {
    config.shutdownTimeout = 30_000;
    jest.useRealTimers();
  }
});

test('a worker failure is reported even when a peer outlasts the deadline', async () => {
  jest.useFakeTimers();
  try {
    const { service, workers } = setup();
    service.startWorkers();
    jest.mocked(workers.instances[0].stop).mockRejectedValueOnce(new Error('worker failed'));
    jest.mocked(workers.instances[1].stop).mockReturnValueOnce(new Promise<void>(() => {}));
    const settled = jest.fn();
    void service.stopWorkers().then(settled);
    await jest.advanceTimersByTimeAsync(30_000);
    expect(settled).toHaveBeenCalledWith(false);
  } finally {
    jest.useRealTimers();
  }
});

test('stopping the service blocks a relay queued behind another submission', async () => {
  const { service, workers, eth, l1 } = setup();
  eth.getBlockNumber.mockResolvedValue(120);
  l1.getEventsSinceBlock.mockResolvedValue([
    { id: 'one', transactionHash: '0x' + 'ab'.repeat(32), blockNumber: 100, payload: '0x01' },
  ]);
  const handlers = GlobalHandler.prototype as any;
  jest.spyOn(handlers, 'getDestinationMessageManagerContract').mockReturnValue({
    getMessageInfo: async () => [false],
  });
  jest.spyOn(handlers, 'getDestinationBridgeContract').mockReturnValue({
    receiveMessage: { populateTransaction: async () => ({}) },
  });
  const signRelay = jest.fn();
  const runExclusive = jest.fn(async (submit: () => Promise<boolean>) => {
    const draining = service.stopWorkers();
    const result = submit();
    await draining;
    return result;
  });
  jest.spyOn(handlers, 'getDestinationWallet').mockReturnValue({
    submissions: { runExclusive },
    signRelay,
  });
  service.startWorkers();
  expect(await workers.calls[0][0].processNextBatch()).toBe(false);
  expect(runExclusive).toHaveBeenCalledTimes(1);
  expect(signRelay).not.toHaveBeenCalled();
  expect(logger.error).not.toHaveBeenCalled();
});

test('the service drain reaches vault sends queued on the Ethereum wallet', async () => {
  const { service, workers } = setup();
  const handle = jest
    .spyOn(VaultControllerUpdateHandler.prototype, 'handle')
    .mockImplementation(async function (this: VaultControllerUpdateHandler) {
      const wallet = this['getL1Wallet']();
      const release = await wallet.submissions.acquire();
      const pending = wallet.sendTransaction({});
      const draining = service.stopWorkers();
      release();
      await expect(pending).rejects.toBe(this['shutdown']?.reason);
      return draining;
    });
  service.startWorkers();
  for (const [processor] of workers.calls) {
    const progressed = await processor.processNextBatch();
    if (handle.mock.calls.length) {
      expect(progressed).toBe(true);
      break;
    }
  }
  expect(handle).toHaveBeenCalledTimes(1);
  expect(logger.error).not.toHaveBeenCalled();
});
