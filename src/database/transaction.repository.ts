import { In, IsNull, LessThan, MoreThan, Not } from 'typeorm';
import { Transaction, TransactionStatus } from '../entities/transactions.entity';
import { BridgeOrigin } from '../types/types';
import { RelayerBaseRepository } from './base.repository';

type PendingRelay = Required<
  Pick<
    Transaction,
    | 'bridgeInitiatedTransactionHash'
    | 'finalizedTransactionHash'
    | 'origin'
    | 'eventType'
    | 'subgraphId'
    | 'originBlockNumber'
    | 'payload'
  >
> & { status: TransactionStatus.Pending };

export class TransactionRepository extends RelayerBaseRepository<Transaction> {
  constructor() {
    super(Transaction);
  }

  async knownHashes(hashes: string[]): Promise<Set<string>> {
    const rows = await this.getRepository().find({
      select: { bridgeInitiatedTransactionHash: true },
      where: { bridgeInitiatedTransactionHash: In(hashes) },
    });
    return new Set(rows.map((row) => row.bridgeInitiatedTransactionHash.toLowerCase()));
  }

  // The source hash index is non-unique. Concurrent claims must serialize before either caller sends.
  async claim(row: PendingRelay): Promise<boolean> {
    return this.getRepository().manager.transaction('SERIALIZABLE', async (manager) => {
      const { bridgeInitiatedTransactionHash } = row;
      if (await manager.existsBy(Transaction, { bridgeInitiatedTransactionHash })) return false;
      await manager.insert(Transaction, row);
      return true;
    });
  }

  releasePending(bridgeInitiatedTransactionHash: string, finalizedTransactionHash: string) {
    return this.getRepository().delete({
      bridgeInitiatedTransactionHash,
      finalizedTransactionHash,
      status: TransactionStatus.Pending,
    });
  }

  async getLastProcessedBlock(origin: BridgeOrigin) {
    const row = await this.getRepository()
      .createQueryBuilder('tx')
      .select('MAX(tx.originBlockNumber)', 'height')
      .where({ origin })
      .getRawOne<{ height: string | null }>();
    return Number(row?.height ?? 0);
  }

  async pendingRelays(
    origin: BridgeOrigin,
    after: number,
    limit: number
  ): Promise<Pick<Transaction, 'id' | 'finalizedTransactionHash'>[]> {
    return this.getRepository().find({
      select: { id: true, finalizedTransactionHash: true },
      where: { origin, status: TransactionStatus.Pending, id: MoreThan(after) },
      order: { id: 'ASC' },
      take: limit,
    });
  }

  async finalizePending(
    origin: BridgeOrigin,
    finalizedTransactionHash: string,
    blockNumber: number
  ) {
    const result = await this.getRepository().update(
      { origin, finalizedTransactionHash, status: TransactionStatus.Pending },
      { status: TransactionStatus.Finalized, blockNumber }
    );
    return Boolean(result.affected);
  }

  async updateStalePending(
    id: number,
    status: TransactionStatus.Failed | TransactionStatus.Finalized,
    blockNumber?: number
  ) {
    const result = await this.getRepository().update(
      { id, status: TransactionStatus.Pending },
      { status, blockNumber }
    );
    return Boolean(result.affected);
  }

  async getFinalizedTransactionsWithoutL1BatchNumber(origin: BridgeOrigin, limit?: number) {
    return this.findMany(
      { origin, status: TransactionStatus.Finalized, l1BatchNumber: IsNull() },
      undefined,
      limit,
      { createdAt: 'ASC' }
    );
  }

  async updateL1BatchNumber(transactionId: number, l1BatchNumber: number): Promise<void> {
    await this.update(transactionId, { l1BatchNumber });
  }

  async getFinalizedTransactionsWithL1BatchNumber(origin: BridgeOrigin, limit?: number) {
    return this.withL1Batch(origin, TransactionStatus.L1BatchFinalized, limit);
  }

  async getFinalizedTransactionsForL1BatchCheck(origin: BridgeOrigin, limit?: number) {
    return this.withL1Batch(origin, TransactionStatus.Finalized, limit);
  }

  private withL1Batch(origin: BridgeOrigin, status: TransactionStatus, limit?: number) {
    return this.findMany({ origin, status, l1BatchNumber: Not(IsNull()) }, undefined, limit, {
      l1BatchNumber: 'ASC',
      createdAt: 'ASC',
    });
  }

  async updateStatusByL1BatchNumber(
    l1BatchNumber: number,
    origin: BridgeOrigin,
    status: TransactionStatus
  ): Promise<void> {
    await this.getRepository().update(
      { l1BatchNumber, origin, status: TransactionStatus.Finalized },
      { status }
    );
  }

  async updateStatusBatch(transactionIds: number[], status: TransactionStatus): Promise<void> {
    if (transactionIds.length) await this.getRepository().update(transactionIds, { status });
  }

  async linkToVaultControllerTransaction(
    transactionIds: number[],
    vaultControllerTransactionId: number
  ): Promise<void> {
    if (transactionIds.length) {
      await this.getRepository().update(transactionIds, {
        vaultControllerTransaction: { id: vaultControllerTransactionId },
      });
    }
  }

  async getStalePendingTransactions(origin: BridgeOrigin, timeoutMinutes: number, limit?: number) {
    return this.findMany(
      {
        origin,
        status: TransactionStatus.Pending,
        createdAt: LessThan(new Date(Date.now() - timeoutMinutes * 60000)),
      },
      undefined,
      limit,
      { createdAt: 'ASC' }
    );
  }
}
