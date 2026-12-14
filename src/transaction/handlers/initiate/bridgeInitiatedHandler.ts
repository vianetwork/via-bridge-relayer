import { workerErrorFields } from '../../workerErrorFields';
import { ethers } from 'ethers';
import type { L1MessageSent, L2MessageSent } from '../../../entities';
import { TransactionStatus } from '../../../entities/transactions.entity';
import { BridgeOrigin } from '../../../types/types';
import logger from '../../../utils/logger';
import { GlobalHandler } from '../globalHandler';

export class BridgeInitiatedHandler extends GlobalHandler {
  async handle(): Promise<boolean> {
    const start = Math.max(
      this.startingBlock,
      await this.transactionRepository.getLastProcessedBlock(this.origin)
    );
    if (this.origin === BridgeOrigin.Ethereum) {
      const probe = await this.unseenEvents(start, Number.MAX_SAFE_INTEGER).next();
      if (probe.done) return false;
    }

    // The index can change during the head read. Reopen the inclusive block with no probe cursor.
    const safeBlock = await this.getLastConfirmedBlockNumber(
      this.originProvider,
      this.originBlockConfirmations
    );
    let submitted = 0;
    for await (const event of this.unseenEvents(start, safeBlock)) {
      if (this.shutdown?.aborted) break;
      try {
        const [delivered] = await this.getDestinationMessageManagerContract().getMessageInfo(
          ethers.keccak256(event.payload)
        );
        if (delivered === true) continue;
        if (delivered !== false) throw new Error('Unrecognized message status');

        if (await this.submit(event)) submitted++;
        if (submitted === this.transactionBatchSize) break;
      } catch (error) {
        if (this.shutdown?.aborted && error === this.shutdown.reason) return submitted > 0;
        logger.error('Relay deferred', {
          origin: this.origin,
          bridgeTxHash: event.transactionHash,
          ...workerErrorFields(error, this.constructor.name, this.origin),
        });
        return false;
      }
    }
    return submitted > 0;
  }

  private async *unseenEvents(block: number, safeBlock: number) {
    const source =
      this.origin === BridgeOrigin.Ethereum
        ? this.l1MessageSentRepository
        : this.l2MessageSentRepository;
    let afterId = '';
    for (;;) {
      const page = await source.getEventsSinceBlock(
        block,
        safeBlock,
        this.transactionBatchSize,
        afterId
      );
      if (!page.length) return;
      for (const { blockNumber, id, transactionHash } of page) {
        if (
          !Number.isSafeInteger(blockNumber) ||
          blockNumber > safeBlock ||
          blockNumber < block ||
          (blockNumber === block && id <= afterId) ||
          typeof id !== 'string' ||
          !id ||
          !ethers.isHexString(transactionHash, 32)
        ) {
          throw new Error('Invalid message page');
        }
        block = blockNumber;
        afterId = id;
      }
      const known = await this.transactionRepository.knownHashes(
        page.map((event) => event.transactionHash)
      );
      for (const event of page) {
        if (!known.has(event.transactionHash.toLowerCase())) yield event;
      }
      if (page.length < this.transactionBatchSize) return;
    }
  }

  private async submit(event: L1MessageSent | L2MessageSent): Promise<boolean> {
    const { to, data } =
      await this.getDestinationBridgeContract().receiveMessage.populateTransaction(event.payload);
    const wallet = this.getDestinationWallet();
    return wallet.submissions.runExclusive(async () => {
      this.shutdown?.throwIfAborted();
      const { signed, hash } = await wallet.signRelay({ to, data });
      if (!hash) throw new Error('Missing signed transaction hash');
      // A lost broadcast response must leave a real hash for receipt reconciliation.
      this.shutdown?.throwIfAborted();
      const claimed = await this.transactionRepository.claim({
        bridgeInitiatedTransactionHash: event.transactionHash,
        finalizedTransactionHash: hash,
        status: TransactionStatus.Pending,
        payload: event.payload,
        origin: this.origin,
        eventType: this.origin === BridgeOrigin.Ethereum ? 'DepositMessageSent' : 'WithdrawalSent',
        subgraphId: event.id,
        originBlockNumber: event.blockNumber,
      });
      if (!claimed) return false;

      try {
        await this.destinationProvider.broadcastTransaction(signed);
      } catch (error) {
        if (ethers.isError(error, 'INSUFFICIENT_FUNDS')) {
          try {
            await this.transactionRepository.releasePending(event.transactionHash, hash);
          } catch (releaseError) {
            logger.error('Could not release rejected relay', {
              finalizedTxHash: hash,
              ...workerErrorFields(releaseError, this.constructor.name, this.origin),
            });
          }
        }
        // Stop the page before a later block can advance the discovery cursor.
        throw error;
      }
      logger.info('Transaction sent', {
        bridgeTxHash: event.transactionHash,
        finalizedTxHash: hash,
      });
      return true;
    });
  }
}
