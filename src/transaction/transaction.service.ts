import { ethers } from 'ethers';
import * as viaEthers from 'via-ethers';
import { TransactionWorker } from './transaction.worker';
import { TransactionProcessor } from './transaction.processor';
import { TransactionRepository } from '../database/transaction.repository';
import { DepositExecutedRepository } from '../database/depositExecuted.repository';
import { VaultControllerTransactionRepository } from '../database/vaultControllerTransaction.repository';
import { MessageSentSource, WithdrawalSource, WithdrawalStateSource } from '../database/interfaces';
import { ContractAddresses, BridgeOrigin } from '../types/types';
import { appConfig } from '../utils/config';
import logger from '../utils/logger';
import { BridgeInitiatedHandler } from './handlers/initiate/bridgeInitiatedHandler';
import { BridgeFinalizeHandler } from './handlers/finalize/bridgeFinalizeHandler';
import { L1BatchNumberHandler } from './handlers/finalize/l1BatchNumberHandler';
import { L1BatchFinalizedHandler } from './handlers/finalize/l1BatchFinalizedHandler';
import { VaultControllerUpdateHandler } from './handlers/finalize/vaultControllerUpdateHandler';
import { WithdrawalStateUpdatedHandler } from './handlers/finalize/withdrawalStateUpdatedHandler';
import { StalePendingTransactionHandler } from './handlers/stale/stalePendingTransactionHandler';

export class TransactionService {
  private readonly shutdown = new AbortController();
  private readonly workers: TransactionWorker[];

  constructor(
    providerEth: ethers.Provider,
    providerVia: viaEthers.Provider,
    contractAddresses: ContractAddresses,
    transactionRepository: TransactionRepository,
    depositExecutedRepository: DepositExecutedRepository,
    messageWithdrawalExecutedRepository: WithdrawalSource,
    l1MessageSentRepository: MessageSentSource,
    l2MessageSentRepository: MessageSentSource,
    vaultControllerTransactionRepository: VaultControllerTransactionRepository,
    withdrawalStateUpdatedRepository: WithdrawalStateSource,
    pollingInterval: number
  ) {
    const workersFor = (origin: BridgeOrigin) => {
      const ethereum = origin === BridgeOrigin.Ethereum;
      const handlers = [
        BridgeInitiatedHandler,
        BridgeFinalizeHandler,
        ...(ethereum
          ? []
          : [
              L1BatchNumberHandler,
              L1BatchFinalizedHandler,
              VaultControllerUpdateHandler,
              WithdrawalStateUpdatedHandler,
            ]),
        StalePendingTransactionHandler,
      ];
      return handlers.map((Handler) => {
        const handler = new Handler(
          transactionRepository,
          depositExecutedRepository,
          messageWithdrawalExecutedRepository,
          l1MessageSentRepository,
          l2MessageSentRepository,
          vaultControllerTransactionRepository,
          withdrawalStateUpdatedRepository,
          contractAddresses,
          origin,
          ethereum ? providerEth : providerVia,
          ethereum ? providerVia : providerEth,
          this.shutdown.signal
        );
        return new TransactionWorker(new TransactionProcessor(handler, origin), pollingInterval);
      });
    };
    this.workers = [...workersFor(BridgeOrigin.Ethereum), ...workersFor(BridgeOrigin.Via)];
  }

  startWorkers(): void {
    for (const worker of this.workers) void worker.start();
  }

  /** Resolves false when a worker failed, so the process can exit nonzero after cleanup. */
  async stopWorkers(): Promise<boolean> {
    this.shutdown.abort();
    const timeoutMs = appConfig.shutdownTimeout;
    let failed = 0;
    // Count each failure as it settles: a slow peer must not hide it behind the deadline.
    const drained = Promise.all(
      this.workers.map((worker) =>
        worker.stop().catch(() => {
          failed++;
        })
      )
    );
    let timer: NodeJS.Timeout;
    const deadline = new Promise<boolean>((resolve) => {
      timer = setTimeout(() => {
        logger.warn('Worker shutdown timed out, continuing database cleanup', { timeoutMs });
        resolve(false);
      }, timeoutMs);
    });
    const completed = await Promise.race([drained.then(() => true), deadline]).finally(() =>
      clearTimeout(timer)
    );
    if (failed) logger.error('Workers failed before shutdown', { failed });
    return completed && !failed;
  }
}
