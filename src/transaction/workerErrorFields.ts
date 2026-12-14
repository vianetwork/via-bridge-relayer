import { DatabaseError } from 'pg';
import { QueryFailedError } from 'typeorm';
import { GraphQLClientError } from '../graphql/graphqlClient';
import { rpcErrorFields } from '../utils/failoverProvider';
import { BridgeOrigin } from '../types/types';

export function workerErrorFields(error: unknown, handler: string, origin?: BridgeOrigin) {
  if (error instanceof QueryFailedError || error instanceof DatabaseError) {
    const driver = error instanceof QueryFailedError ? error.driverError : error;
    const { code } = driver as { code?: string };
    return {
      handler,
      origin: origin === undefined ? undefined : BridgeOrigin[origin],
      category: 'Database error',
      sqlState: typeof code === 'string' && /^[0-9A-Z]{5}$/.test(code) ? code : undefined,
    };
  }
  return error instanceof GraphQLClientError ? error.logFields : rpcErrorFields(error);
}
