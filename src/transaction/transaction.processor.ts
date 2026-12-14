import { GraphQLClientError } from '../graphql/graphqlClient';
import { rpcErrorFields } from '../utils/failoverProvider';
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
        ...(error instanceof GraphQLClientError ? error.logFields : rpcErrorFields(error)),
      });
      return false;
    }
  }
}
