import { L1MessageSent } from '../entities/l1MessageSent.entity';
import { L2MessageSent } from '../entities/l2MessageSent.entity';
import { GraphBaseRepository } from './base.repository';

export class MessageSentRepository extends GraphBaseRepository<L1MessageSent | L2MessageSent> {
  getEventsSinceBlock(lastBlock: number, safeBlock: number, limit: number, afterId = '') {
    return this.getRepository()
      .createQueryBuilder('event')
      .where('(event.blockNumber, event.id) > (:lastBlock, :afterId)', { lastBlock, afterId })
      .andWhere('event.blockNumber <= :safeBlock', { safeBlock })
      .orderBy('event.blockNumber', 'ASC')
      .addOrderBy('event.id', 'ASC')
      .limit(limit)
      .getMany();
  }
}
