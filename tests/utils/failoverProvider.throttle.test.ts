import { ethers } from 'ethers';
import { FailoverProvider } from '../../src/utils/failoverProvider';

jest.mock('../../src/utils/logger', () => ({
  log: { info: jest.fn(), warn: jest.fn(), error: jest.fn() },
}));

const reply = (statusCode: number, body: unknown) => ({
  statusCode,
  statusMessage: String(statusCode),
  headers: { 'content-type': 'application/json' },
  body: new TextEncoder().encode(JSON.stringify(body)),
});

afterEach(() => ethers.FetchRequest.registerGetUrl(ethers.FetchRequest.createGetUrlFunc()));

test('a throttled broadcast stays uncertain when the resend reports low balance', async () => {
  let broadcasts = 0;
  ethers.FetchRequest.registerGetUrl(async (request) => {
    const body = JSON.parse(ethers.toUtf8String(request.body!));
    const calls: { id: number; method: string }[] = Array.isArray(body) ? body : [body];
    if (calls.some(({ method }) => method === 'eth_sendRawTransaction') && ++broadcasts === 1) {
      return reply(429, {});
    }
    const results = calls.map(({ id, method }) =>
      method !== 'eth_sendRawTransaction'
        ? { jsonrpc: '2.0', id, result: '0x1' }
        : {
            jsonrpc: '2.0',
            id,
            error: { code: -32000, message: 'insufficient funds for gas * price + value' },
          }
    );
    return reply(200, Array.isArray(body) ? results : results[0]);
  });
  const provider = new FailoverProvider({
    rpcUrls: ['http://rpc1.example', 'http://rpc2.example'],
    name: 'ETH',
    retryDelay: 1,
  });
  try {
    await provider.getBlockNumber();
    const error = await provider.broadcastTransaction('0x02').catch((e) => e);
    expect(broadcasts).toBeGreaterThan(1);
    expect(error).toMatchObject({ code: 'SERVER_ERROR', statusCode: 429, attempt: 1 });
  } finally {
    for (const rpc of (provider as unknown as { providers: ethers.JsonRpcProvider[] }).providers) {
      rpc?.destroy();
    }
  }
});
