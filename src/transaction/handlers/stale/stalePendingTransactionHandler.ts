import { ethers } from 'ethers';
import { GlobalHandler } from '../globalHandler';
import { Transaction, TransactionStatus } from '../../../entities/transactions.entity';
import {
  VaultControllerTransaction,
  VaultControllerTransactionStatus,
} from '../../../entities/vaultControllerTransaction.entity';
import { BridgeOrigin } from '../../../types/types';
import logger from '../../../utils/logger';
import { appConfig } from '../../../utils/config';
import * as viaEthers from 'via-ethers';

/**
 * Handler responsible for checking stale pending transactions and updating their status
 * based on blockchain receipts.
 *
 * This handler:
 * 1. Fetches pending Transaction records older than PENDING_TX_TIMEOUT_MINUTES
 * 2. Fetches pending VaultControllerTransaction records older than PENDING_TX_TIMEOUT_MINUTES (VIA origin only)
 * 3. For each transaction, gets the receipt from the appropriate chain
 * 4. Updates status based on receipt:
 *    - receipt.status === 1: mark as appropriate success status
 *    - otherwise: look for another delivery of the message, wait, or send it again
 *      (a VaultControllerTransaction is marked as Failed)
 */
export class StalePendingTransactionHandler extends GlobalHandler {
  async handle(): Promise<boolean> {
    let hasProcessedItems = false;

    // Process stale Transaction entities
    const staleTxProcessed = await this.processStaleTransactions();
    if (staleTxProcessed) {
      hasProcessedItems = true;
    }

    // Process stale VaultControllerTransaction entities (only for Via origin)
    // VaultController transactions are always sent to ETH chain (L1)
    if (this.origin === BridgeOrigin.Via) {
      const staleVctProcessed = await this.processStaleVaultControllerTransactions();
      if (staleVctProcessed) {
        hasProcessedItems = true;
      }
    }

    return hasProcessedItems;
  }

  /**
   * Process stale pending Transaction entities
   */
  private async processStaleTransactions(): Promise<boolean> {
    const staleTransactions = await this.transactionRepository.getStalePendingTransactions(
      this.origin,
      appConfig.pendingTxTimeoutMinutes,
      this.transactionBatchSize
    );

    if (staleTransactions.length === 0) {
      return false;
    }

    logger.info('Processing stale pending transactions', {
      origin: this.origin,
      count: staleTransactions.length,
      timeoutMinutes: appConfig.pendingTxTimeoutMinutes,
    });

    let hasProcessedItems = false;

    for (const transaction of staleTransactions) {
      try {
        const result = await this.checkAndUpdateTransaction(transaction);
        if (result) {
          hasProcessedItems = true;
        }
      } catch (error) {
        logger.error('Error processing stale transaction', {
          transactionId: transaction.id,
          finalizedTxHash: transaction.finalizedTransactionHash,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return hasProcessedItems;
  }

  /**
   * Check transaction receipt and update status accordingly
   *
   * For Via chain destination (origin is Ethereum):
   *   - Receipt status must be 1 AND transaction should have l1BatchNumber
   * For Ethereum destination (origin is Via):
   *   - Receipt status must be 1 AND need to wait for block confirmations
   */
  private async checkAndUpdateTransaction(transaction: Transaction): Promise<boolean> {
    const txHash = transaction.finalizedTransactionHash;

    // Get receipt from destination chain
    // For ETH origin: destination is VIA (L2)
    // For VIA origin: destination is ETH (L1)
    const provider = this.destinationProvider;

    logger.debug('Checking receipt for stale transaction', {
      transactionId: transaction.id,
      txHash,
      origin: this.origin,
    });

    const receipt = await provider.getTransactionReceipt(txHash);

    if (receipt === null || receipt.status === 0) {
      return this.recoverTransaction(transaction, receipt !== null);
    }

    if (receipt.status === 1) {
      // Transaction succeeded on chain - but need additional checks based on destination

      if (this.origin === BridgeOrigin.Ethereum) {
        // Destination is Via (L2) - need to check for l1BatchNumber
        const viaReceipt = receipt as viaEthers.types.TransactionReceipt;

        if (!viaReceipt.l1BatchNumber) {
          // l1BatchNumber not yet available - transaction not fully confirmed
          logger.debug(
            'Stale transaction receipt missing l1BatchNumber - waiting for batch inclusion',
            {
              transactionId: transaction.id,
              txHash,
              blockNumber: receipt.blockNumber,
            }
          );
          return false;
        }

        // Transaction has l1BatchNumber - mark as Finalized
        logger.info('Stale transaction confirmed with l1BatchNumber - marking as Finalized', {
          transactionId: transaction.id,
          txHash,
          blockNumber: receipt.blockNumber,
          l1BatchNumber: viaReceipt.l1BatchNumber,
        });

        await this.transactionRepository.updatePending(transaction, {
          status: TransactionStatus.Finalized,
          blockNumber: Number(receipt.blockNumber),
        });
        return true;
      } else {
        // Destination is Ethereum (L1) - need to check block confirmations
        const currentBlockNumber = await this.l1Provider.getBlockNumber();
        const confirmations = currentBlockNumber - Number(receipt.blockNumber);
        const requiredConfirmations = appConfig.ethWaitBlockConfirmations;

        if (confirmations < requiredConfirmations) {
          // Not enough confirmations yet
          logger.debug('Stale transaction waiting for block confirmations', {
            transactionId: transaction.id,
            txHash,
            blockNumber: receipt.blockNumber,
            currentBlockNumber,
            confirmations,
            requiredConfirmations,
          });
          return false;
        }

        // Enough confirmations - mark as Finalized
        logger.info(
          'Stale transaction confirmed with sufficient block confirmations - marking as Finalized',
          {
            transactionId: transaction.id,
            txHash,
            blockNumber: receipt.blockNumber,
            confirmations,
            requiredConfirmations,
          }
        );

        await this.transactionRepository.updatePending(transaction, {
          status: TransactionStatus.Finalized,
          blockNumber: Number(receipt.blockNumber),
        });
        return true;
      }
    }

    return false;
  }

  /** The saved transaction did not deliver the message. Another one may have, or the message is sent again. */
  private async recoverTransaction(transaction: Transaction, reverted: boolean): Promise<boolean> {
    const { id, payload, finalizedTransactionHash: txHash } = transaction;
    const saveHash = async (finalizedTransactionHash: string) => {
      const change = { finalizedTransactionHash };
      if (await this.transactionRepository.updatePending(transaction, change)) return;
      // Nothing may be sent for it any more.
      throw new Error('Another worker has changed the row');
    };

    // Rows from old relayer versions can lack the payload, and then nothing can be recovered.
    const delivery = payload ? await this.findDelivery(payload) : null;
    if (!payload || (reverted && !delivery)) {
      logger.warn('Stale transaction did not deliver its message - marking as Failed', {
        transactionId: id,
        txHash,
      });
      await this.transactionRepository.updatePending(transaction, {
        status: TransactionStatus.Failed,
      });
      return true;
    }

    if (delivery && ![ethers.ZeroHash, txHash].includes(delivery)) {
      logger.warn('Message was delivered by another transaction', { transactionId: id, delivery });
      await saveHash(delivery);
      return this.checkAndUpdateTransaction({ ...transaction, finalizedTransactionHash: delivery });
    }

    if (!delivery && !(await this.destinationProvider.getTransaction(txHash))) {
      // Not even waiting: the relayer stopped before sending, or the transaction was dropped.
      // This cannot pay twice, because the message manager accepts each message once.
      const hash = await this.deliver(payload, saveHash);
      logger.warn('Stale transaction not found on chain - sent the message again', {
        transactionId: id,
        previousTxHash: txHash,
        txHash: hash,
      });
      return false;
    }

    logger.warn('Stale transaction still waits for its block or for the index', {
      transactionId: id,
      txHash,
    });
    // Saving restarts the timeout, so that every old row gets its turn.
    await saveHash(txHash);
    return false;
  }

  /**
   * Process stale pending VaultControllerTransaction entities
   * VaultController transactions are always sent to ETH (L1)
   */
  private async processStaleVaultControllerTransactions(): Promise<boolean> {
    const staleTransactions =
      await this.vaultControllerTransactionRepository.getStalePendingTransactions(
        appConfig.pendingTxTimeoutMinutes,
        this.transactionBatchSize
      );

    if (staleTransactions.length === 0) {
      return false;
    }

    logger.info('Processing stale pending VaultControllerTransactions', {
      count: staleTransactions.length,
      timeoutMinutes: appConfig.pendingTxTimeoutMinutes,
    });

    let hasProcessedItems = false;

    for (const vct of staleTransactions) {
      try {
        const result = await this.checkAndUpdateVaultControllerTransaction(vct);
        if (result) {
          hasProcessedItems = true;
        }
      } catch (error) {
        logger.error('Error processing stale VaultControllerTransaction', {
          vctId: vct.id,
          txHash: vct.transactionHash,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return hasProcessedItems;
  }

  /**
   * Check VaultControllerTransaction receipt and update status accordingly
   *
   * VaultController transactions are always on L1 (Ethereum), so they need
   * to wait for block confirmations before being considered confirmed.
   */
  private async checkAndUpdateVaultControllerTransaction(
    vct: VaultControllerTransaction
  ): Promise<boolean> {
    const txHash = vct.transactionHash;

    // VaultController transactions are always on L1 (ETH)
    const provider = this.l1Provider;

    logger.debug('Checking receipt for stale VaultControllerTransaction', {
      vctId: vct.id,
      txHash,
      l1BatchNumber: vct.l1BatchNumber,
    });

    const receipt = await provider.getTransactionReceipt(txHash);

    if (receipt === null) {
      // Transaction not found - mark as Failed
      logger.warn('Stale VaultControllerTransaction not found on chain - marking as Failed', {
        vctId: vct.id,
        txHash,
        createdAt: vct.createdAt,
      });

      await this.vaultControllerTransactionRepository.updateStatus(
        vct.id as number,
        VaultControllerTransactionStatus.Failed
      );
      return true;
    }

    if (receipt.status === 0) {
      // Transaction failed on chain - mark as Failed
      logger.warn('Stale VaultControllerTransaction failed on chain - marking as Failed', {
        vctId: vct.id,
        txHash,
        blockNumber: receipt.blockNumber,
      });

      await this.vaultControllerTransactionRepository.updateStatus(
        vct.id as number,
        VaultControllerTransactionStatus.Failed
      );
      return true;
    }

    if (receipt.status === 1) {
      // Transaction succeeded on chain - check block confirmations
      const currentBlockNumber = await this.l1Provider.getBlockNumber();
      const confirmations = currentBlockNumber - Number(receipt.blockNumber);
      const requiredConfirmations = appConfig.ethWaitBlockConfirmations;

      if (confirmations < requiredConfirmations) {
        // Not enough confirmations yet
        logger.debug('Stale VaultControllerTransaction waiting for block confirmations', {
          vctId: vct.id,
          txHash,
          blockNumber: receipt.blockNumber,
          currentBlockNumber,
          confirmations,
          requiredConfirmations,
        });
        return false;
      }

      // Enough confirmations - mark as Confirmed
      // Note: The WithdrawalStateUpdatedHandler will later move it to ReadyToClaim
      logger.info(
        'Stale VaultControllerTransaction confirmed with sufficient block confirmations - marking as Confirmed',
        {
          vctId: vct.id,
          txHash,
          blockNumber: receipt.blockNumber,
          confirmations,
          requiredConfirmations,
        }
      );

      await this.vaultControllerTransactionRepository.updateStatus(
        vct.id as number,
        VaultControllerTransactionStatus.Confirmed
      );
      return true;
    }

    return false;
  }
}
