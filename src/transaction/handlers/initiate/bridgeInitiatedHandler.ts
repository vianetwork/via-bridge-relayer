import { BridgeOrigin } from '../../../types/types';
import logger from '../../../utils/logger';
import { GlobalHandler } from '../globalHandler';
import { TransactionStatus, L1MessageSent, L2MessageSent } from '../../../entities';

export class BridgeInitiatedHandler extends GlobalHandler {
  async handle(): Promise<boolean> {
    const lastProcessedBlockFromDb = await this.transactionRepository.getLastProcessedBlock(
      this.origin
    );
    const lastProcessedBlock = Math.max(lastProcessedBlockFromDb, this.startingBlock);

    // Without a new message, an idle Ethereum bridge makes no RPC call.
    if (
      this.origin === BridgeOrigin.Ethereum &&
      (await this.getNewEvents(lastProcessedBlock, Number.MAX_SAFE_INTEGER)).length === 0
    ) {
      return false;
    }

    const safeBlock = await this.getLastConfirmedBlockNumber(
      this.originProvider,
      this.originBlockConfirmations
    );
    return this.processNewBridgeInitiatedEvents(
      await this.getNewEvents(lastProcessedBlock, safeBlock)
    );
  }

  /**
   * The cursor is inclusive, so a query starts with messages that are already known.
   * A page that holds nothing else must not end the search, or later messages are never found.
   */
  private async getNewEvents(
    fromBlock: number,
    toBlock: number
  ): Promise<Array<L1MessageSent | L2MessageSent>> {
    const repository =
      this.origin === BridgeOrigin.Ethereum
        ? this.l1MessageSentRepository
        : this.l2MessageSentRepository;

    let afterId = '';
    for (;;) {
      const events = await repository.getEventsSinceBlock(
        fromBlock,
        toBlock,
        this.transactionBatchSize,
        afterId
      );
      const rows = await this.transactionRepository.findByPayloads(events.map((e) => e.payload));
      const newEvents = [];
      for (const event of events) {
        const row = rows.find(({ payload }) => payload === event.payload);
        if (!row) {
          newEvents.push(event);
        } else if (
          this.origin === BridgeOrigin.Via &&
          newEvents.length === 0 &&
          (row.bridgeInitiatedTransactionHash !== event.transactionHash ||
            row.originBlockNumber !== event.blockNumber)
        ) {
          // After a rollback, the same message can come from another block or another transaction.
          // Its row can move the cursor, so it must wait until earlier new messages are saved.
          await this.transactionRepository.updateOrigin(row.id, event);
        }
      }
      if (newEvents.length > 0 || events.length < this.transactionBatchSize) return newEvents;
      ({ blockNumber: fromBlock, id: afterId } = events[events.length - 1]);
    }
  }

  private async processNewBridgeInitiatedEvents(
    events: Array<L1MessageSent | L2MessageSent>
  ): Promise<boolean> {
    let hasProcessed = false;
    for (const event of events) {
      try {
        const transactionHash = event.transactionHash;

        logger.debug('Processing event', { eventId: event.id, transactionHash });

        const payload = event.payload;

        // Determine event type
        const eventType =
          this.origin === BridgeOrigin.Ethereum ? 'DepositMessageSent' : 'WithdrawalSent';
        const save = (finalizedTransactionHash: string) =>
          this.transactionRepository.create({
            bridgeInitiatedTransactionHash: transactionHash,
            finalizedTransactionHash,
            status: TransactionStatus.Pending,
            payload: payload,
            origin: this.origin,
            eventType: eventType,
            subgraphId: event.id,
            originBlockNumber: Number(event.blockNumber),
          });

        const delivery = await this.findDelivery(payload);
        if (delivery) {
          logger.warn('Message was already delivered - saving it without sending', {
            bridgeTxHash: transactionHash,
            finalizedTxHash: delivery,
          });
          await save(delivery);
        } else {
          // The hash is saved first. After a stop, StalePendingTransactionHandler finds the transaction or sends it again.
          const hash = await this.deliver(payload, save);
          logger.info('Transaction sent successfully:', {
            bridgeTxHash: transactionHash,
            finalizedTxHash: hash,
          });
        }

        hasProcessed = true;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        const errorStack = error instanceof Error ? error.stack : undefined;
        logger.error('Error processing event', {
          eventId: event.id,
          error: errorMessage,
          stack: errorStack,
        });
        return false;
      }
    }
    return hasProcessed;
  }
}
