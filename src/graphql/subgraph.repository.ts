import type {
  MessageSentSource,
  WithdrawalSource,
  WithdrawalStateSource,
} from '../database/interfaces';
import type { WithdrawalStateUpdatedEvent } from '../database/vaultControllerTransaction.repository';
import type { L1MessageSent, MessageWithdrawalExecuted } from '../entities';
import { GraphQLClient } from './graphqlClient';
import {
  MESSAGE_SENT_QUERY,
  MESSAGE_WITHDRAWAL_EXECUTED_BY_HASHES_QUERY,
  WITHDRAWAL_STATE_UPDATED_BY_L1_BATCH_QUERY,
} from './queries';

type GraphRow<T> = Record<keyof T, string>;

export class SubgraphRepository
  implements MessageSentSource, WithdrawalSource, WithdrawalStateSource
{
  private readonly client: GraphQLClient;

  constructor(client: GraphQLClient) {
    this.client = client;
  }

  async getEventsSinceBlock(lastBlock: number, safeBlock: number, limit: number, afterId = '') {
    const { messageSents } = await this.client.query<{ messageSents: GraphRow<L1MessageSent>[] }>(
      MESSAGE_SENT_QUERY,
      { lastBlock: String(lastBlock), afterId, safeBlock: String(safeBlock), limit }
    );
    return messageSents.map((row) => ({
      ...row,
      blockNumber: Number(row.blockNumber),
      blockTimestamp: Number(row.blockTimestamp),
    }));
  }

  async getEventsByTransactionHashes(hashes: string[]) {
    if (!hashes.length) return [];
    const { messageWithdrawalExecuteds } = await this.client.query<{
      messageWithdrawalExecuteds: GraphRow<MessageWithdrawalExecuted>[];
    }>(MESSAGE_WITHDRAWAL_EXECUTED_BY_HASHES_QUERY, {
      hashes: hashes.map((hash) => (hash.startsWith('0x') ? hash : '0x' + hash).toLowerCase()),
    });
    return messageWithdrawalExecuteds.map((row) => ({
      ...row,
      vaultNonce: Number(row.vaultNonce),
      shares: Number(row.shares),
      blockNumber: Number(row.blockNumber),
    }));
  }

  async getWithdrawalStateUpdatedEvents(batches: number[], maxBlock: number, limit: number) {
    if (!batches.length) return [];
    const { withdrawalStateUpdateds } = await this.client.query<{
      withdrawalStateUpdateds: GraphRow<WithdrawalStateUpdatedEvent>[];
    }>(WITHDRAWAL_STATE_UPDATED_BY_L1_BATCH_QUERY, {
      l1Batches: batches.map(String),
      maxBlock: String(maxBlock),
      limit,
    });
    return withdrawalStateUpdateds.map((row) => ({
      ...row,
      l1Batch: Number(row.l1Batch),
      messageCount: Number(row.messageCount),
      blockNumber: Number(row.blockNumber),
      blockTimestamp: Number(row.blockTimestamp),
    }));
  }
}
