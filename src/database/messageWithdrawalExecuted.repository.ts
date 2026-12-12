import { In } from 'typeorm';
import { MessageWithdrawalExecuted } from '../entities/messageWithdrawalExecuted.entity';
import { GraphBaseRepository } from './base.repository';

export class MessageWithdrawalExecutedRepository extends GraphBaseRepository<MessageWithdrawalExecuted> {
  constructor() {
    super(MessageWithdrawalExecuted);
  }

  async getEventsByTransactionHashes(hashes: string[]): Promise<MessageWithdrawalExecuted[]> {
    if (!hashes.length) return [];
    return this.getRepository().findBy({ transactionHash: In(hashes) });
  }
}
