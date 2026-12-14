import { workerErrorFields } from './workerErrorFields';
import logger from '../utils/logger';
import { BridgeOrigin } from '../types/types';
import { Handler } from './handlers/interfaces/handler';

export class TransactionProcessor {
  private readonly handler: Handler;
  private readonly origin?: BridgeOrigin;

  constructor(handler: Handler, origin?: BridgeOrigin) {
    this.handler = handler;
    this.origin = origin;
  }

  async processNextBatch(): Promise<boolean> {
    try {
      return await this.handler.handle();
    } catch (error) {
      logger.error('Worker deferred batch', {
        handler: this.handler.constructor.name,
        origin: this.origin === undefined ? undefined : BridgeOrigin[this.origin],
        ...workerErrorFields(error, this.handler.constructor.name, this.origin),
      });
      return false;
    }
  }
}
