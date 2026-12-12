import { GraphQLClient } from '../../src/graphql/graphqlClient';
import { SubgraphRepository } from '../../src/graphql/subgraph.repository';

function setup() {
  const client = new GraphQLClient({ endpoint: 'https://graph.example', retryAttempts: 1 });
  const query = jest.spyOn(client, 'query');
  return { source: new SubgraphRepository(client), query };
}

test('the Graph cursor filters ties by ID only at the lower block and includes the safe height', async () => {
  const { source, query } = setup();
  const event = {
    id: 'a',
    transactionHash: '0xab',
    payload: '0x12',
    blockNumber: '151',
    blockTimestamp: '55',
  };
  query.mockResolvedValue({ messageSents: [event] });
  expect(await source.getEventsSinceBlock(150, 151, 10, 'z')).toEqual([
    { ...event, blockNumber: 151, blockTimestamp: 55 },
  ]);
  const [document, variables] = query.mock.calls[0];
  expect(variables).toEqual({ lastBlock: '150', afterId: 'z', safeBlock: '151', limit: 10 });
  const normalized = document.replace(/\s+/g, ' ');
  expect(normalized).toContain('blockNumber_lte: $safeBlock');
  expect(normalized).toContain(
    'or: [{ blockNumber_gt: $lastBlock }, { blockNumber: $lastBlock, id_gt: $afterId }]'
  );
  expect(normalized).toContain('orderBy: blockNumber orderDirection: asc first: $limit');
});

test('execution lookups carry only normalized destination hashes and avoid empty requests', async () => {
  const { source, query } = setup();
  expect(await source.getEventsByTransactionHashes([])).toEqual([]);
  expect(query).not.toHaveBeenCalled();
  query.mockResolvedValue({
    messageWithdrawalExecuteds: [
      {
        transactionHash: '0xaa',
        shares: '25',
        vaultNonce: '4',
        blockNumber: '150',
      },
    ],
  });
  expect(await source.getEventsByTransactionHashes(['0xAA', 'BB'])).toEqual([
    { transactionHash: '0xaa', shares: 25, vaultNonce: 4, blockNumber: 150 },
  ]);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('transactionHash_in: $hashes'), {
    hashes: ['0xaa', '0xbb'],
  });
});

test('vault reads preserve exact exchange rates and the confirmed batch bound', async () => {
  const { source, query } = setup();
  expect(await source.getWithdrawalStateUpdatedEvents([], 150, 10)).toEqual([]);
  expect(query).not.toHaveBeenCalled();
  const rate = '123456789012345678901';
  query.mockResolvedValue({
    withdrawalStateUpdateds: [
      {
        l1Batch: '3',
        messageCount: '2',
        exchangeRate: rate,
        blockNumber: '150',
        blockTimestamp: '99',
      },
    ],
  });
  expect(await source.getWithdrawalStateUpdatedEvents([3], 150, 10)).toEqual([
    { l1Batch: 3, messageCount: 2, exchangeRate: rate, blockNumber: 150, blockTimestamp: 99 },
  ]);
  expect(query).toHaveBeenCalledWith(expect.stringContaining('l1Batch_in: $l1Batches'), {
    l1Batches: ['3'],
    maxBlock: '150',
    limit: 10,
  });
});
