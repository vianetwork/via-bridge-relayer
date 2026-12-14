import { displayUrl } from '../../src/utils/displayUrl';

const originalEnv = process.env;
afterEach(() => {
  process.env = originalEnv;
});

test('displays the origin with port or a constant for invalid endpoints', () => {
  expect(displayUrl('https://marker@[::1]:8545/marker')).toBe('https://[::1]:8545');
  expect(displayUrl('invalid/marker')).toBe('[invalid URL]');
});

test('Graph request failures do not expose invalid authorization headers', async () => {
  const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
  const endpoint = 'https://graph.example/subgraphs/marker';
  const client = new GraphQLClient({ endpoint, apiKey: 'marker\nnewline', retryAttempts: 1 });
  const request = jest.spyOn(global, 'fetch').mockImplementation(async (_, init) => {
    new Headers(init?.headers);
    return new Response('{}');
  });
  await expect(client.query('query {}')).rejects.toThrow(/^Network error$/);
  expect(request).toHaveBeenCalledWith(endpoint, expect.anything());
});

test.each(['ENOTFOUND', 'ECONNRESET'])('Graph keeps only %s from fetch', async (code) => {
  const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
  const client = new GraphQLClient({ endpoint: 'https://graph.example', retryAttempts: 1 });
  const cause = { code, message: 'marker' };
  jest.spyOn(global, 'fetch').mockRejectedValue(Object.assign(new Error('marker'), { cause }));
  const result = await client.query('query {}').catch((error: unknown) => error);
  expect(result).toMatchObject({ method: 'POST', code, category: 'Network error' });
  expect(result).toHaveProperty('message', `Network error: ${code}`);
  expect(result).not.toHaveProperty('cause');
  expect(JSON.stringify(result)).not.toContain('marker');
});

test.each(['development', 'production'])(
  'scrubs URLs before every %s transport writes',
  async (mode) => {
    process.env = { ...originalEnv, NODE_ENV: mode, ENABLE_FILE_LOGGING: 'true' };
    jest.resetModules();
    const logger = (await import('../../src/utils/logger')).default;
    const outputs = logger.transports.map((transport) => {
      const lines: string[] = [];
      transport.log = (info, next) => {
        lines.push(info[Symbol.for('message')]);
        next();
      };
      return lines;
    });

    const url =
      'https://markerUser:markerPass@rpc.example:8443/v2/markerPath?key=markerQuery#markerFragment';
    const error = Object.assign(new Error(`requestUrl="${url}"`), {
      info: { requestUrl: url, attempts: [url] },
      cause: new Error(`retry ${url}`),
    });
    Object.assign(error, { self: error });
    try {
      logger.error(`failed ${url} and https://other.example?marker`, {
        error,
        stack: error.stack,
        amount: 1n,
      });
      logger.error('Unhandled Rejection', { reason: [url] });
      logger.error('Provider connectivity test failed', error);
      expect(outputs).toHaveLength(3);
      for (const lines of outputs) {
        expect(lines).toHaveLength(3);
        for (const line of lines) {
          expect(line).not.toContain('marker');
          expect(line).toContain('https://rpc.example:8443');
        }
        expect(lines[0]).toContain('https://other.example');
        expect(lines[0]).toContain('retry https://rpc.example:8443');
        expect(lines[0]).toContain('requestUrl');
      }
      expect(error.info.requestUrl).toBe(url);
    } finally {
      logger.close();
    }
  }
);

test('scrubs URLs with any scheme length or leading punctuation in linear time', async () => {
  process.env = { ...originalEnv, NODE_ENV: 'development' };
  jest.resetModules();
  const logger = (await import('../../src/utils/logger')).default;
  const lines: string[] = [];
  for (const transport of logger.transports) {
    transport.log = (info, next) => {
      lines.push(info[Symbol.for('message')]);
      next();
    };
  }
  const started = Date.now();
  logger.error(`${'a'.repeat(33)}://example.com/markerPath ${'a-'.repeat(32000)}`);
  logger.error('Error: -https://example.com/markerPath');
  expect(Date.now() - started).toBeLessThan(1000);
  expect(lines.join('\n')).not.toContain('markerPath');
  expect(lines.join('\n')).toContain('Error: -https://example.com');
});

test('Graph retries and downstream logs contain only local failure fields', async () => {
  process.env = { ...originalEnv, NODE_ENV: 'production', LOG_LEVEL: 'warn' };
  jest.resetModules();
  const logger = (await import('../../src/utils/logger')).default;
  const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
  const outputs = logger.transports.map((transport) => {
    const lines: string[] = [];
    transport.log = (info, next) => {
      lines.push(info[Symbol.for('message')]);
      next();
    };
    return lines;
  });
  const client = new GraphQLClient({
    endpoint: 'https://graph.example',
    retryAttempts: 2,
    retryDelay: 1,
  });
  const request = jest.spyOn(global, 'fetch');
  try {
    request
      .mockImplementationOnce(
        async () => new Response('markerBody', { status: 503, statusText: 'markerReason' })
      )
      .mockImplementationOnce(async () =>
        Response.json({
          data: { partial: 'markerPayload' },
          errors: [
            {
              message: 'markerBare',
              path: ['markerPath'],
              extensions: { code: 'FORBIDDEN', stacktrace: ['markerStack'] },
            },
          ],
        })
      );
    const failure = await client.query('query {}').catch((error: unknown) => error);
    if (!(failure instanceof Error)) throw new Error('Expected the query to fail');
    logger.error('Worker failure', failure);
    for (const lines of outputs) {
      expect(lines.join('\n')).not.toMatch(/marker|stack|graphqlErrors|cause/i);
      expect(lines.join('\n')).toContain('POST');
      expect(lines.join('\n')).toContain('FORBIDDEN');
    }
    expect(outputs.flat().join('\n')).toContain('"statusCode":503');
    expect(failure).toMatchObject({ method: 'POST', code: 'FORBIDDEN', statusCode: 200 });
    expect(failure.stack).toBeUndefined();
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    logger.close();
  }
});

test('unknown Graph codes, invalid JSON and network causes cannot become log fields', async () => {
  const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
  const client = new GraphQLClient({ endpoint: 'https://graph.example', retryAttempts: 1 });
  const request = jest.spyOn(global, 'fetch');
  request
    .mockResolvedValueOnce(
      Response.json({ errors: [{ message: 'marker', extensions: { code: 'marker' } }] })
    )
    .mockResolvedValueOnce(new Response('marker invalid JSON'))
    .mockResolvedValueOnce(Response.json({ data: null }))
    .mockResolvedValueOnce(Response.json({ data: [] }))
    .mockRejectedValueOnce({ cause: { code: 'marker' }, message: 'marker' })
    .mockRejectedValueOnce({ name: 'TimeoutError', message: 'marker' });
  for (const category of [
    'GraphQL error',
    'Invalid response',
    'Invalid response',
    'Invalid response',
    'Network error',
    'Request timeout',
  ]) {
    const failure = await client.query('query {}').catch((error: unknown) => error);
    if (!(failure instanceof Error)) throw new Error('Expected the query to fail');
    expect(failure.message).toBe(category);
    expect(JSON.stringify(failure)).not.toContain('marker');
    expect(failure.stack).toBeUndefined();
  }
});

test('Graph accepts fractional milliseconds without failing before fetch', async () => {
  const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
  const client = new GraphQLClient({
    endpoint: 'https://graph.example',
    requestTimeout: 1000.5,
    retryAttempts: 1,
  });
  jest.spyOn(global, 'fetch').mockResolvedValueOnce(Response.json({ data: { events: [] } }));
  await expect(client.query('query {}')).resolves.toEqual({ events: [] });
});

test.each([408, 429, 503, 'RATE_LIMITED', 'INTERNAL_SERVER_ERROR'])(
  'Graph retries %s',
  async (status) => {
    const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
    const client = new GraphQLClient({ endpoint: 'https://graph.example', retryDelay: 1 });
    const request = jest
      .spyOn(global, 'fetch')
      .mockResolvedValueOnce(
        typeof status === 'number'
          ? new Response(null, { status })
          : Response.json({ errors: [{ extensions: { code: status } }] })
      )
      .mockResolvedValueOnce(Response.json({ data: { events: [1] } }));
    await expect(client.query('query {}')).resolves.toEqual({ events: [1] });
    expect(request).toHaveBeenCalledTimes(2);
  }
);

test.each([
  400,
  401,
  404,
  499,
  'GRAPHQL_VALIDATION_FAILED',
  'GRAPHQL_PARSE_FAILED',
  'FORBIDDEN',
  'UNAUTHENTICATED',
  'BAD_USER_INPUT',
])('No retry for %s', async (failure) => {
  const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
  const client = new GraphQLClient({ endpoint: 'https://graph.example', retryDelay: 1 });
  const response =
    typeof failure === 'number'
      ? new Response(null, { status: failure })
      : Response.json({
          errors: [{ extensions: { code: 'RATE_LIMITED' } }, { extensions: { code: failure } }],
        });
  const request = jest.spyOn(global, 'fetch').mockResolvedValue(response);
  await expect(client.query('query {}')).rejects.toMatchObject(
    typeof failure === 'number' ? { statusCode: failure } : { code: failure }
  );
  expect(request).toHaveBeenCalledTimes(1);
});

test('LOG_LEVEL=trace still writes errors and debug output', async () => {
  process.env = { ...originalEnv, NODE_ENV: 'development', LOG_LEVEL: 'trace' };
  jest.resetModules();
  const logger = (await import('../../src/utils/logger')).default;
  const lines: string[] = [];
  for (const transport of logger.transports) {
    transport.log = (info, next) => {
      lines.push(info[Symbol.for('message')]);
      next();
    };
  }
  logger.error('markerError');
  logger.debug('markerDebug');
  expect(lines.join('\n')).toContain('markerError');
  expect(lines.join('\n')).toContain('markerDebug');
});

test.each([false, true])(
  'Graph releases an HTTP error body and keeps its status, cancel rejects: %p',
  async (cancelRejects) => {
    const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
    const client = new GraphQLClient({ endpoint: 'https://graph.example', retryAttempts: 1 });
    const failed = new Response('busy', { status: 503 });
    const cancel = jest
      .spyOn(failed.body!, 'cancel')
      .mockImplementation(() =>
        cancelRejects ? Promise.reject(new Error('cancel failed')) : Promise.resolve()
      );
    jest.spyOn(global, 'fetch').mockResolvedValueOnce(failed);
    await expect(client.query('query {}')).rejects.toMatchObject({
      category: 'HTTP error',
      statusCode: 503,
    });
    expect(cancel).toHaveBeenCalledTimes(1);
  }
);

test('console-only startup does not create a log directory', async () => {
  process.env = { ...originalEnv, NODE_ENV: 'development', ENABLE_FILE_LOGGING: 'false' };
  jest.resetModules();
  const fs = await import('node:fs');
  const mkdir = jest.spyOn(fs.default, 'mkdirSync');
  try {
    const logger = (await import('../../src/utils/logger')).default;
    expect(logger.transports).toHaveLength(1);
    expect(mkdir).not.toHaveBeenCalledWith('logs', expect.anything());
    logger.close();
  } finally {
    mkdir.mockRestore();
  }
});
