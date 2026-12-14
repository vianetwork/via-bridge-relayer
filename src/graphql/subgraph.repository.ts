import { ethers } from 'ethers';
import type {
  MessageSentSource,
  WithdrawalSource,
  WithdrawalStateSource,
} from '../database/interfaces';
import { GraphQLClient } from './graphqlClient';
import {
  MESSAGE_SENT_QUERY,
  MESSAGE_WITHDRAWAL_EXECUTED_BY_HASHES_QUERY,
  WITHDRAWAL_STATE_UPDATED_BY_L1_BATCH_QUERY,
} from './queries';

function bytes(value: unknown, length?: number) {
  if (!ethers.isHexString(value, length ?? true) || value === '0x')
    throw new Error('Invalid bytes');
  return value;
}

function uint(value: unknown) {
  if (typeof value !== 'string' || !/^\d{1,78}$/.test(value) || BigInt(value) > ethers.MaxUint256) {
    throw new Error('Invalid unsigned integer');
  }
  return value;
}

const safeUint = (value: unknown) => ethers.getNumber(uint(value));

function events<T>(rows: unknown, fields: (row: Record<string, unknown>) => T) {
  if (!Array.isArray(rows)) throw new Error('Missing event collection');
  return rows.map((row) => {
    if (typeof row?.id !== 'string' || !row.id.trim()) throw new Error('Invalid event ID');
    return {
      id: row.id as string,
      transactionHash: bytes(row.transactionHash, 32),
      blockNumber: safeUint(row.blockNumber),
      ...fields(row),
    };
  });
}

export class SubgraphRepository
  implements MessageSentSource, WithdrawalSource, WithdrawalStateSource
{
  constructor(private readonly client: GraphQLClient) {}

  getEventsSinceBlock(lastBlock: number, safeBlock: number, limit: number, afterId = '') {
    return this.client.query(
      MESSAGE_SENT_QUERY,
      { lastBlock: String(lastBlock), afterId, safeBlock: String(safeBlock), limit },
      ({ messageSents }) =>
        events(messageSents, (row) => ({
          payload: bytes(row.payload),
          blockTimestamp: safeUint(row.blockTimestamp),
        }))
    );
  }

  async getEventsByTransactionHashes(hashes: string[]) {
    if (!hashes.length) return [];
    return this.client.query(
      MESSAGE_WITHDRAWAL_EXECUTED_BY_HASHES_QUERY,
      { hashes: hashes.map((hash) => (hash.startsWith('0x') ? hash : '0x' + hash).toLowerCase()) },
      ({ messageWithdrawalExecuteds }) =>
        events(messageWithdrawalExecuteds, (row) => ({
          vaultNonce: uint(row.vaultNonce),
          shares: uint(row.shares),
          l1Vault: bytes(row.l1Vault, 20),
          receiver: bytes(row.receiver, 20),
        }))
    );
  }

  async getWithdrawalStateUpdatedEvents(batches: number[], maxBlock: number, limit: number) {
    if (!batches.length) return [];
    return this.client.query(
      WITHDRAWAL_STATE_UPDATED_BY_L1_BATCH_QUERY,
      { l1Batches: batches.map(String), maxBlock: String(maxBlock), limit },
      ({ withdrawalStateUpdateds }) =>
        events(withdrawalStateUpdateds, (row) => ({
          l1Batch: safeUint(row.l1Batch),
          exchangeRate: uint(row.exchangeRate),
          messageCount: safeUint(row.messageCount),
          blockTimestamp: safeUint(row.blockTimestamp),
        }))
    );
  }
}
