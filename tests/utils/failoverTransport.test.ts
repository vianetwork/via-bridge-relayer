import { ethers } from 'ethers';
import { FailoverProvider } from '../../src/utils/failoverProvider';

test('a 401 standby gets one request and no network detection retries', async () => {
  jest.useFakeTimers();
  const rpcUrls = ['https://primary.example', 'https://standby.example'];
  const standby: string[] = [];
  let primaryDown = false;
  jest.spyOn(ethers.FetchRequest.prototype, 'send').mockImplementation(async function (
    this: ethers.FetchRequest
  ) {
    const request = JSON.parse(ethers.toUtf8String(this.body!));
    const batch = Array.isArray(request) ? request : [request];
    if (this.url === rpcUrls[1]) {
      standby.push(...batch.map(({ method }) => method));
      return new ethers.FetchResponse(401, 'marker', {}, null, this);
    }
    if (primaryDown) return new ethers.FetchResponse(503, 'Unavailable', {}, null, this);
    const results = batch.map(({ id, method }) => ({
      id,
      jsonrpc: '2.0',
      result: method === 'eth_chainId' ? '0x1' : '0x64',
    }));
    return new ethers.FetchResponse(
      200,
      'OK',
      {},
      ethers.toUtf8Bytes(JSON.stringify(results)),
      this
    );
  });
  try {
    const provider = new FailoverProvider({ rpcUrls, maxRetries: 2 });
    const first = provider.getBlockNumber();
    await jest.advanceTimersByTimeAsync(500);
    expect(await first).toBe(100);
    expect(standby).toEqual([]);

    primaryDown = true;
    const failure = expect(provider.getBlockNumber()).rejects.toMatchObject({
      method: 'getBlockNumber',
      index: 1,
      attempt: 2,
      code: 'SERVER_ERROR',
      statusCode: 401,
    });
    await jest.advanceTimersByTimeAsync(100);
    await failure;
    await jest.advanceTimersByTimeAsync(3000);
    expect(standby).toEqual(['eth_blockNumber']);
  } finally {
    jest.useRealTimers();
  }
});
