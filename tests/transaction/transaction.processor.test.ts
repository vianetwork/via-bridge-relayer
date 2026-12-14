import { TransactionProcessor } from '../../src/transaction/transaction.processor';
import { GraphQLClient } from '../../src/graphql/graphqlClient';
import { BridgeOrigin } from '../../src/types/types';
import logger from '../../src/utils/logger';

jest.mock('../../src/utils/logger', () => ({ error: jest.fn(), warn: jest.fn() }));

test.each([true, false])('the worker receives handler progress %s', async (progress) => {
  const processor = new TransactionProcessor({ handle: async () => progress });
  expect(await processor.processNextBatch()).toBe(progress);
  expect(logger.error).not.toHaveBeenCalled();
});

test('an exhausted Graph request logs the handler and safe fields once', async () => {
  jest
    .spyOn(global, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(
      Response.json({ errors: [{ message: 'marker', extensions: { code: 'RATE_LIMITED' } }] })
    );
  const client = new GraphQLClient({
    endpoint: 'https://graph.example',
    retryAttempts: 2,
    retryDelay: 1,
  });
  class Discovery {
    handle() {
      return client.query('query {}', {}, () => true);
    }
  }
  const processor = new TransactionProcessor(new Discovery());
  expect(await processor.processNextBatch()).toBe(false);
  expect(logger.error).toHaveBeenCalledTimes(1);
  expect(logger.error).toHaveBeenCalledWith('Worker deferred batch', {
    handler: 'Discovery',
    method: 'POST',
    category: 'GraphQL error',
    statusCode: 200,
    code: 'RATE_LIMITED',
    attempt: 2,
  });
});

test('a deferred batch names the relay direction', async () => {
  class BridgeFinalizeHandler {
    handle(): Promise<boolean> {
      throw Object.assign(new Error('marker'), { code: 'TIMEOUT' });
    }
  }
  const processor = new TransactionProcessor(new BridgeFinalizeHandler(), BridgeOrigin.Via);
  expect(await processor.processNextBatch()).toBe(false);
  expect(logger.error).toHaveBeenCalledWith(
    'Worker deferred batch',
    expect.objectContaining({ handler: 'BridgeFinalizeHandler', origin: 'Via' })
  );
});

test('a denied query reports its direction and SQLSTATE without transmitting driver details', async () => {
  const { QueryFailedError } = await import('typeorm');
  class Discovery {
    async handle(): Promise<boolean> {
      throw new QueryFailedError(
        'marker query',
        ['marker parameter'],
        Object.assign(new Error('marker remote'), { code: '42501' })
      );
    }
  }
  const processor = new TransactionProcessor(new Discovery(), BridgeOrigin.Via);
  expect(await processor.processNextBatch()).toBe(false);
  expect(logger.error).toHaveBeenCalledWith('Worker deferred batch', {
    handler: 'Discovery',
    origin: 'Via',
    category: 'Database error',
    sqlState: '42501',
  });
});

test('a PostgreSQL pool rejection is distinguishable from an RPC failure', async () => {
  const { DatabaseError } = await import('pg');
  const error = Object.assign(new DatabaseError('marker', 0, 'error'), { code: '53300' });
  class Lookup {
    async handle(): Promise<boolean> {
      throw error;
    }
  }
  await new TransactionProcessor(new Lookup(), BridgeOrigin.Ethereum).processNextBatch();
  expect(logger.error).toHaveBeenCalledWith('Worker deferred batch', {
    handler: 'Lookup',
    origin: 'Ethereum',
    category: 'Database error',
    sqlState: '53300',
  });
});
