import { L1MessageSent } from '../entities/l1MessageSent.entity';
import { GraphBaseRepository } from './base.repository';
import { IL1MessageSentRepository } from './interfaces';

export class L1MessageSentRepository
  extends GraphBaseRepository<L1MessageSent>
  implements IL1MessageSentRepository
{
  constructor() {
    super(L1MessageSent);
  }

  async getEventsSinceBlock(
    lastBlock: number,
    safeBlock: number,
    limit: number = 100,
    afterId: string = ''
  ): Promise<L1MessageSent[]> {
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
