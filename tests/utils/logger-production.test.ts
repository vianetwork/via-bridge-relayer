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

test('Graph fetch errors keep the network code and omit the cause text', async () => {
  const { GraphQLClient } = await import('../../src/graphql/graphqlClient');
  const client = new GraphQLClient({ endpoint: 'https://graph.example', retryAttempts: 1 });
  jest.spyOn(global, 'fetch').mockRejectedValue(
    Object.assign(new Error('marker'), {
      cause: { code: 'ENOTFOUND', message: 'marker' },
    })
  );
  await expect(client.query('query {}')).rejects.toThrow(/^Network error: ENOTFOUND$/);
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
