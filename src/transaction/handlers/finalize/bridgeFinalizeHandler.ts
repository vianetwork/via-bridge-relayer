import { workerErrorFields } from '../../workerErrorFields';
import { BridgeOrigin } from '../../../types/types';
import logger from '../../../utils/logger';
import { GlobalHandler } from '../globalHandler';

export class BridgeFinalizeHandler extends GlobalHandler {
  async handle(): Promise<boolean> {
    let finalized = 0;
    for await (const { transactionHash, blockNumber } of this.executions()) {
      try {
        if (
          await this.transactionRepository.finalizePending(
            this.origin,
            transactionHash,
            blockNumber
          )
        ) {
          logger.info('Transaction finalized via subgraph event', {
            finalizedTxHash: transactionHash,
            blockNumber,
          });
          if (++finalized === this.transactionBatchSize) break;
        }
      } catch (error) {
        logger.error('Could not finalize pending transaction', {
          origin: this.origin,
          finalizedTxHash: transactionHash,
          blockNumber,
          ...workerErrorFields(error, this.constructor.name, this.origin),
        });
        if (this.origin === BridgeOrigin.Via) return false;
      }
    }
    return finalized > 0;
  }

  private async *executions() {
    let after = 0;
    let safeBlock: number | undefined;
    for (;;) {
      const pending = await this.transactionRepository.pendingRelays(
        this.origin,
        after,
        this.transactionBatchSize
      );
      if (!pending.length) return;
      const hashes = new Set(pending.map((row) => row.finalizedTransactionHash.toLowerCase()));
      let matches = await this.matchingExecutions(hashes);
      if (safeBlock === undefined && matches.length) {
        safeBlock = await this.getLastConfirmedBlockNumber(
          this.destinationProvider,
          this.destinationBlockConfirmations
        );
        matches = await this.matchingExecutions(hashes);
      }
      for (const event of matches) {
        if (safeBlock !== undefined && event.blockNumber <= safeBlock) yield event;
      }
      if (pending.length < this.transactionBatchSize) return;
      after = pending[pending.length - 1].id;
    }
  }

  private async matchingExecutions(hashes: Set<string>) {
    const source =
      this.origin === BridgeOrigin.Ethereum
        ? this.depositExecutedRepository
        : this.messageWithdrawalExecutedRepository;
    const events = await source.getEventsByTransactionHashes([...hashes]);
    return events.filter(
      (event) =>
        hashes.has(event.transactionHash.toLowerCase()) &&
        Number.isSafeInteger(event.blockNumber) &&
        event.blockNumber > this.destinationStartingBlock
    );
  }
}
