import { DepositExecuted } from '../entities/depositExecuted.entity';
import { GraphBaseRepository } from './base.repository';
import { BridgeMessage, IDepositExecutedRepository } from './interfaces';

export class DepositExecutedRepository
  extends GraphBaseRepository<DepositExecuted>
  implements IDepositExecutedRepository
{
  constructor() {
    super(DepositExecuted);
  }

  async findByMessage(message: BridgeMessage): Promise<DepositExecuted | null> {
    const { nonce, vault, receiver: user, shares } = message;
    return this.getRepository().findOneBy({ nonce, vault, user, shares } as any);
  }

  async getEventsSinceBlock(
    lastBlock: number,
    safeBlock: number,
    limit: number
  ): Promise<DepositExecuted[]> {
    const repository = this.getRepository();
    return await repository
      .createQueryBuilder('event')
      .where('event.blockNumber > :lastBlock', { lastBlock })
      .andWhere('event.blockNumber <= :safeBlock', { safeBlock })
      .orderBy('event.blockNumber', 'ASC')
      .limit(limit)
      .getMany();
  }
}
