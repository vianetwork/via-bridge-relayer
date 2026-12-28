import { L2MessageSent } from '../entities/l2MessageSent.entity';
import { GraphBaseRepository } from './base.repository';
import { IL2MessageSentRepository } from './interfaces';

export class L2MessageSentRepository
  extends GraphBaseRepository<L2MessageSent>
  implements IL2MessageSentRepository
{
  constructor() {
    super(L2MessageSent);
  }

  async getEventsSinceBlock(
    lastBlock: number,
    safeBlock: number,
    limit: number = 100,
    afterId: string = ''
  ): Promise<L2MessageSent[]> {
    const repository = this.getRepository();
    return await repository
      .createQueryBuilder('event')
      .where('(event.blockNumber, event.id) > (:lastBlock, :afterId)', { lastBlock, afterId })
      .andWhere('event.blockNumber <= :safeBlock', { safeBlock })
      .orderBy('event.blockNumber', 'ASC')
      .addOrderBy('event.id', 'ASC')
      .limit(limit)
      .getMany();
  }
}
