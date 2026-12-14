import { In } from 'typeorm';
import { DepositExecuted } from '../entities/depositExecuted.entity';
import { GraphBaseRepository } from './base.repository';

export class DepositExecutedRepository extends GraphBaseRepository<DepositExecuted> {
  constructor() {
    super(DepositExecuted);
  }

  getEventsByTransactionHashes(
    hashes: string[]
  ): Promise<Pick<DepositExecuted, 'transactionHash' | 'blockNumber'>[]> {
    return this.getRepository().find({
      select: { transactionHash: true, blockNumber: true },
      where: { transactionHash: In(hashes) },
    });
  }
}
