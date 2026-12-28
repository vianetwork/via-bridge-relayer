import { ethers } from 'ethers';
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
      const known = new Set(rows.map((row) => row.payload));
      const newEvents = events.filter((event) => !known.has(event.payload));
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

        const alreadyRelayed = await this.isMessageAlreadyRelayed(payload);
        if (alreadyRelayed) {
          logger.debug('Message already relayed on destination chain, skipping:', {
            transactionHash,
            payloadHash: ethers.keccak256(payload),
          });
          continue;
        }

        // Determine event type
        const eventType =
          this.origin === BridgeOrigin.Ethereum ? 'DepositMessageSent' : 'WithdrawalSent';

        // Send transaction to destination
        const contractTx = await this.finalizeBridgeTransaction({ payload });

        logger.info('Transaction sent successfully:', {
          bridgeTxHash: transactionHash,
          finalizedTxHash: contractTx.hash,
        });

        await this.transactionRepository.create({
          bridgeInitiatedTransactionHash: transactionHash,
          finalizedTransactionHash: contractTx.hash,
          status: TransactionStatus.Pending,
          payload: payload,
          origin: this.origin,
          eventType: eventType,
          subgraphId: event.id,
          originBlockNumber: Number(event.blockNumber),
        });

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

  private async finalizeBridgeTransaction(transaction: any): Promise<any> {
    const payload = transaction.payload;

    const bridgeContract = this.getDestinationBridgeContract();
    const wallet = this.getDestinationWallet();
    const destinationChain = this.origin === BridgeOrigin.Ethereum ? 'Via' : 'Ethereum';

    logger.info('Attempting to send transaction', {
      destinationChain,
      walletAddress: wallet.address,
      origin: this.origin,
    });

    try {
      const tx = await bridgeContract.receiveMessage.populateTransaction(payload);
      return await wallet.sendTransaction({
        to: tx.to,
        data: tx.data,
      });
    } catch (txError) {
      const errorMsg = txError instanceof Error ? txError.message : String(txError);
      const errorStack = txError instanceof Error ? txError.stack : undefined;
      logger.error('Failed to send transaction', {
        error: errorMsg,
        stack: errorStack,
        destinationChain,
        walletAddress: wallet.address,
      });
      throw txError;
    }
  }

  private async isMessageAlreadyRelayed(payload: string): Promise<boolean> {
    const messageManagerContract = this.getDestinationMessageManagerContract();
    const payloadHash = ethers.keccak256(payload);

    try {
      const [status] = await messageManagerContract.getMessageInfo(payloadHash);
      return status;
    } catch (error) {
      logger.warn('Failed to check message relay status, proceeding with relay', {
        payloadHash,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
    }
  }
}
