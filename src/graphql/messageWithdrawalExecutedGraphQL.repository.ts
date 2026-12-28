import { MessageWithdrawalExecuted } from '../entities/messageWithdrawalExecuted.entity';
import { BridgeMessage, IMessageWithdrawalExecutedRepository } from '../database/interfaces';
import { GraphQLClient } from './graphqlClient';
import {
  MESSAGE_WITHDRAWAL_EXECUTED_QUERY,
  MESSAGE_WITHDRAWAL_EXECUTED_BY_HASHES_QUERY,
  MESSAGE_WITHDRAWAL_EXECUTED_BY_MESSAGE_QUERY,
} from './queries';
import { MessageWithdrawalExecutedQueryResponse, GraphQLMessageWithdrawalExecuted } from './types';

/**
 * GraphQL-based repository for MessageWithdrawalExecuted events.
 * Queries The Graph API instead of direct PostgreSQL access.
 */
export class MessageWithdrawalExecutedGraphQLRepository implements IMessageWithdrawalExecutedRepository {
  private client: GraphQLClient;
  private connected: boolean = false;

  constructor(client: GraphQLClient) {
    this.client = client;
  }

  async connect(): Promise<void> {
    this.connected = true;
  }

  async disconnect(): Promise<void> {
    this.connected = false;
  }

  isDbConnected(): boolean {
    return this.connected;
  }

  async findByMessage(message: BridgeMessage): Promise<MessageWithdrawalExecuted | null> {
    if (!this.connected) {
      throw new Error('GraphQL repository not connected');
    }

    const { nonce, vault, receiver, shares } = message;
    const response = await this.client.query<MessageWithdrawalExecutedQueryResponse>(
      MESSAGE_WITHDRAWAL_EXECUTED_BY_MESSAGE_QUERY,
      {
        vaultNonce: nonce.toString(),
        l1Vault: vault.toLowerCase(),
        receiver: receiver.toLowerCase(),
        shares: shares.toString(),
      }
    );
    const [event] = response.messageWithdrawalExecuteds;
    return event ? this.transformToEntity(event) : null;
  }

  async getEventsSinceBlock(
    lastBlock: number,
    safeBlock: number,
    limit: number
  ): Promise<MessageWithdrawalExecuted[]> {
    if (!this.connected) {
      throw new Error('GraphQL repository not connected');
    }

    // Note: The TypeORM implementation uses blockNumber > lastBlock (exclusive)
    // We adjust the query to match this behavior by using blockNumber_gt
    const query = `
      query MessageWithdrawalExecuteds($lastBlock: BigInt!, $safeBlock: BigInt!, $limit: Int!) {
        messageWithdrawalExecuteds(
          where: { blockNumber_gt: $lastBlock, blockNumber_lte: $safeBlock }
          orderBy: blockNumber
          orderDirection: asc
          first: $limit
        ) {
          id
          vaultNonce
          l1Vault
          receiver
          shares
          blockNumber
          blockTimestamp
          transactionHash
        }
      }
    `;

    const response = await this.client.query<MessageWithdrawalExecutedQueryResponse>(query, {
      lastBlock: lastBlock.toString(),
      safeBlock: safeBlock.toString(),
      limit,
    });

    return response.messageWithdrawalExecuteds.map((event) => this.transformToEntity(event));
  }

  async getEventsByTransactionHashes(
    transactionHashes: string[]
  ): Promise<MessageWithdrawalExecuted[]> {
    if (!this.connected) {
      throw new Error('GraphQL repository not connected');
    }

    if (transactionHashes.length === 0) {
      return [];
    }

    // Ensure all hashes are properly formatted (0x-prefixed lowercase)
    const formattedHashes = transactionHashes.map((hash) => {
      const cleanHash = hash.startsWith('0x') ? hash : `0x${hash}`;
      return cleanHash.toLowerCase();
    });

    const response = await this.client.query<MessageWithdrawalExecutedQueryResponse>(
      MESSAGE_WITHDRAWAL_EXECUTED_BY_HASHES_QUERY,
      { hashes: formattedHashes }
    );

    return response.messageWithdrawalExecuteds.map((event) => this.transformToEntity(event));
  }

  /**
   * Transform GraphQL response to MessageWithdrawalExecuted entity format
   */
  private transformToEntity(event: GraphQLMessageWithdrawalExecuted): MessageWithdrawalExecuted {
    const entity = {
      id: event.id,
      vaultNonce: Number(event.vaultNonce),
      l1Vault: event.l1Vault,
      receiver: event.receiver,
      shares: Number(event.shares),
      blockNumber: Number(event.blockNumber),
      transactionHash: event.transactionHash,
    } as MessageWithdrawalExecuted;

    return entity;
  }
}
