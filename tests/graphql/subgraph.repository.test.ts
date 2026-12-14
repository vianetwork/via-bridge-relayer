import { GraphQLClient } from '../../src/graphql/graphqlClient';
import { SubgraphRepository } from '../../src/graphql/subgraph.repository';

function setup(...responses: unknown[]) {
  const request = jest.spyOn(global, 'fetch');
  for (const data of responses) request.mockResolvedValueOnce(Response.json({ data }));
  const client = new GraphQLClient({
    endpoint: 'https://graph.example',
    retryAttempts: responses.length,
    retryDelay: 1,
  });
  return {
    source: new SubgraphRepository(client),
    request,
    body: () => JSON.parse(String(request.mock.calls[0][1]?.body)),
  };
}

const event = {
  id: 'a',
  transactionHash: '0x' + 'ab'.repeat(32),
  payload: '0x12',
  blockNumber: '151',
  blockTimestamp: '55',
};

test('the Graph cursor filters ties at the lower block and includes the safe height', async () => {
  const { source, body } = setup({ messageSents: [event] });
  expect(await source.getEventsSinceBlock(150, 151, 10, 'z')).toEqual([
    { ...event, blockNumber: 151, blockTimestamp: 55 },
  ]);
  const { query, variables } = body();
  expect(variables).toEqual({ lastBlock: '150', afterId: 'z', safeBlock: '151', limit: 10 });
  const normalized = query.replace(/\s+/g, ' ');
  expect(normalized).toContain('blockNumber_lte: $safeBlock');
  expect(normalized).toContain(
    'or: [{ blockNumber_gt: $lastBlock }, { blockNumber: $lastBlock, id_gt: $afterId }]'
  );
  expect(normalized).toContain('orderBy: blockNumber orderDirection: asc first: $limit');
});

const withdrawal = {
  id: 'w',
  transactionHash: event.transactionHash,
  shares: '9007199254740993',
  vaultNonce: '9007199254741003',
  blockNumber: '150',
  l1Vault: '0x' + '11'.repeat(20),
  receiver: '0x' + '22'.repeat(20),
};

test.each([
  { shares: (1n << 256n).toString() },
  { vaultNonce: '-1' },
  { l1Vault: '0x' + '11'.repeat(19) },
  { receiver: '0x' + '22'.repeat(21) },
  { transactionHash: '0x' + 'ab'.repeat(31) },
])('invalid withdrawal field %p cannot reach vault preparation', async (invalid) => {
  const { source } = setup({ messageWithdrawalExecuteds: [{ ...withdrawal, ...invalid }] });
  await expect(source.getEventsByTransactionHashes([event.transactionHash])).rejects.toMatchObject({
    category: 'Invalid response',
  });
});

test('execution lookups normalize destination hashes and keep uint256 values exact', async () => {
  const { source, request, body } = setup({ messageWithdrawalExecuteds: [withdrawal] });
  expect(await source.getEventsByTransactionHashes([])).toEqual([]);
  expect(request).not.toHaveBeenCalled();
  expect(
    await source.getEventsByTransactionHashes(['0x' + 'AB'.repeat(32), 'BB'.repeat(32)])
  ).toEqual([{ ...withdrawal, blockNumber: 150 }]);
  expect(body().query).toContain('transactionHash_in: $hashes');
  expect(body().variables.hashes).toEqual([event.transactionHash, '0x' + 'bb'.repeat(32)]);
});

test('vault reads preserve exchange rates and the confirmed batch bound', async () => {
  const row = {
    id: 'u',
    transactionHash: event.transactionHash,
    l1Batch: '3',
    messageCount: '2',
    exchangeRate: '123456789012345678901',
    blockNumber: '150',
    blockTimestamp: '99',
  };
  const { source, request, body } = setup({ withdrawalStateUpdateds: [row] });
  expect(await source.getWithdrawalStateUpdatedEvents([], 150, 10)).toEqual([]);
  expect(request).not.toHaveBeenCalled();
  expect(await source.getWithdrawalStateUpdatedEvents([3], 150, 10)).toEqual([
    { ...row, l1Batch: 3, messageCount: 2, blockNumber: 150, blockTimestamp: 99 },
  ]);
  expect(body().query).toContain('l1Batch_in: $l1Batches');
  expect(body().variables).toEqual({ l1Batches: ['3'], maxBlock: '150', limit: 10 });
});

test.each([null, '', ' ', '1.5', '9007199254740992', '-1', 'marker'])(
  'invalid height %p retries before a valid zero',
  async (blockNumber) => {
    const { source, request } = setup(
      { messageSents: [{ ...event, blockNumber }] },
      { messageSents: [{ ...event, blockNumber: '0' }] }
    );
    expect(await source.getEventsSinceBlock(0, 151, 10)).toMatchObject([{ blockNumber: 0 }]);
    expect(request).toHaveBeenCalledTimes(2);
  }
);

test.each([
  {},
  { messageSents: [null] },
  { messageSents: [{ ...event, transactionHash: 'marker' }] },
  { messageSents: [{ ...event, payload: '0x1' }] },
])('malformed result %# fails safely after the retry budget', async (data) => {
  const { source, request } = setup(data, data);
  const failure = await source.getEventsSinceBlock(0, 151, 10).catch((error) => error);
  expect(failure).toMatchObject({ category: 'Invalid response', attempt: 2, statusCode: 200 });
  expect(JSON.stringify(failure)).not.toContain('marker');
  expect(request).toHaveBeenCalledTimes(2);
});
