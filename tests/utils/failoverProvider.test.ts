import { log } from '../../src/utils/logger';
import { ethers } from 'ethers';
import {
  FailoverProvider,
  FailoverProviderConfig,
  rpcErrorFields,
} from '../../src/utils/failoverProvider';

// Mock ethers
jest.mock('ethers', () => ({
  ethers: {
    AbstractProvider: class AbstractProvider {},
    JsonRpcProvider: jest.fn(),
    FetchRequest: class {
      constructor(readonly url: string) {}
      setThrottleParams() {}
    },
  },
}));

// Mock logger
jest.mock('../../src/utils/logger', () => ({
  log: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

describe('FailoverProvider', () => {
  let mockProviders: any[];
  let config: FailoverProviderConfig;

  beforeEach(() => {
    jest.clearAllMocks();

    // Reset mock implementations
    mockProviders = [];
    (ethers.JsonRpcProvider as jest.Mock).mockImplementation(({ url }) => {
      const provider = {
        url,
        _network: { chainId: 1n },
        pollingInterval: 4000,
        getBlockNumber: jest.fn().mockResolvedValue(12345),
        getBlock: jest.fn().mockResolvedValue({ number: 12345 }),
        getTransaction: jest.fn().mockResolvedValue({ hash: '0x123' }),
        getTransactionReceipt: jest.fn().mockResolvedValue({ status: 1 }),
        getBalance: jest.fn().mockResolvedValue(BigInt('1000000000000000000')),
        getCode: jest.fn().mockResolvedValue('0x'),
        getStorage: jest.fn().mockResolvedValue('0x0'),
        call: jest.fn().mockResolvedValue('0x'),
        estimateGas: jest.fn().mockResolvedValue(BigInt('21000')),
        broadcastTransaction: jest.fn().mockResolvedValue({ hash: '0x456' }),
        getLogs: jest.fn().mockResolvedValue([]),
        getNetwork: jest.fn().mockResolvedValue({ chainId: 1 }),
        getFeeData: jest.fn().mockResolvedValue({ gasPrice: BigInt('20000000000') }),
        getTransactionCount: jest.fn().mockResolvedValue(42),
        on: jest.fn(),
        off: jest.fn(),
        removeAllListeners: jest.fn(),
        _detectNetwork: jest.fn().mockResolvedValue({ chainId: 1 }),
        send: jest.fn().mockResolvedValue({}),
      };
      mockProviders.push(provider);
      return provider;
    });

    config = {
      rpcUrls: ['http://rpc1.example.com', 'http://rpc2.example.com', 'http://rpc3.example.com'],
      maxRetries: 3,
      retryDelay: 100,
      requestTimeout: 1000,
      autoFailover: true,
      name: 'TestProvider',
    };
  });

  describe('constructor', () => {
    it('should throw error when no RPC URLs provided', () => {
      const invalidConfig = { ...config, rpcUrls: [] };

      expect(() => new FailoverProvider(invalidConfig)).toThrow(
        'At least one RPC URL must be provided'
      );
    });

    it('only constructs the primary until failover', () => {
      new FailoverProvider(config);
      expect(ethers.JsonRpcProvider).toHaveBeenCalledTimes(1);
      expect(ethers.JsonRpcProvider).toHaveBeenCalledWith(
        expect.objectContaining({ url: config.rpcUrls[0] }),
        undefined,
        {
          staticNetwork: true,
        }
      );
      expect(mockProviders[0].pollingInterval).toBe(12000);
    });
  });

  describe('executeWithFailover', () => {
    it('should execute method successfully on first try', async () => {
      const provider = new FailoverProvider(config);

      const result = await provider.getBlockNumber();

      expect(result).toBe(12345);
      expect(mockProviders[0].getBlockNumber).toHaveBeenCalledTimes(1);
    });

    it('retries the primary while its network is unknown', async () => {
      const provider = new FailoverProvider(config);
      Object.defineProperty(mockProviders[0], '_network', {
        get() {
          throw new Error('not ready');
        },
      });
      mockProviders[0].getBlockNumber.mockRejectedValueOnce(new Error('network error'));

      await expect(provider.getBlockNumber()).resolves.toBe(12345);
      expect(mockProviders[0].getBlockNumber).toHaveBeenCalledTimes(2);
      expect(ethers.JsonRpcProvider).toHaveBeenCalledTimes(1);
    });

    it('should failover to next provider on network error', async () => {
      const provider = new FailoverProvider(config);

      // Make first provider fail with network error
      mockProviders[0].getBlockNumber.mockRejectedValue(new Error('network error'));

      const result = await provider.getBlockNumber();

      expect(result).toBe(12345);
      expect(mockProviders[0].getBlockNumber).toHaveBeenCalledTimes(1);
      expect(mockProviders[1].getBlockNumber).toHaveBeenCalledTimes(1);
      const network = mockProviders[0]._network;
      expect(ethers.JsonRpcProvider).toHaveBeenLastCalledWith(
        expect.objectContaining({ url: config.rpcUrls[1] }),
        network,
        {
          staticNetwork: network,
        }
      );
      expect(mockProviders[1].pollingInterval).toBe(12000);
    });

    it('should handle timeout', async () => {
      const provider = new FailoverProvider({ ...config, requestTimeout: 50 });

      // Make first provider hang
      mockProviders[0].getBlockNumber.mockImplementation(
        () => new Promise((resolve) => setTimeout(resolve, 100))
      );

      const result = await provider.getBlockNumber();

      // Should failover to second provider
      expect(result).toBe(12345);
      expect(log.warn).toHaveBeenCalledWith('TestProvider: RPC request failed', {
        method: 'getBlockNumber',
        index: 0,
        attempt: 1,
        code: 'TIMEOUT',
      });
    });

    it('drops unknown codes and does not invent startup metadata', () => {
      expect(rpcErrorFields({ code: 'marker', shortMessage: 'marker' })).toEqual({
        code: 'UNKNOWN_ERROR',
      });
    });

    it('returns a definite low-balance rejection to the worker without rebroadcasting', async () => {
      const provider = new FailoverProvider({ ...config, retryDelay: 1 });
      const broadcast = mockProviders[0].broadcastTransaction;
      broadcast.mockRejectedValueOnce({ code: 'INSUFFICIENT_FUNDS' });
      await expect(provider.broadcastTransaction('signed')).rejects.toMatchObject({
        code: 'INSUFFICIENT_FUNDS',
        attempt: 1,
      });
      expect(broadcast).toHaveBeenCalledTimes(1);
    });

    it('a later rejection cannot rule out acceptance of a timed-out broadcast', async () => {
      const provider = new FailoverProvider({
        ...config,
        rpcUrls: [config.rpcUrls[0]],
        retryDelay: 1,
      });
      mockProviders[0].broadcastTransaction
        .mockRejectedValueOnce({ code: 'TIMEOUT' })
        .mockRejectedValue({ code: 'INSUFFICIENT_FUNDS' });
      await expect(provider.broadcastTransaction('signed')).rejects.toMatchObject({
        code: 'TIMEOUT',
        attempt: 1,
      });
      expect(mockProviders[0].broadcastTransaction).toHaveBeenCalledTimes(3);
    });

    it('sends identical bytes to a third endpoint after a timeout and a low-balance reply', async () => {
      const send = jest
        .fn()
        .mockRejectedValueOnce({ code: 'TIMEOUT' })
        .mockRejectedValueOnce({ code: 'INSUFFICIENT_FUNDS' })
        .mockResolvedValueOnce({ hash: '0x456' });
      (ethers.JsonRpcProvider as jest.Mock).mockImplementation(({ url }) => ({
        _network: { chainId: 1n },
        broadcastTransaction: (signed: string) => send(url, signed),
      }));
      const provider = new FailoverProvider(config);
      await expect(provider.broadcastTransaction('signed')).resolves.toEqual({ hash: '0x456' });
      expect(send.mock.calls).toEqual(config.rpcUrls.map((url) => [url, 'signed']));
    });

    it('retries a single endpoint without logging remote text', async () => {
      const provider = new FailoverProvider({ ...config, rpcUrls: [config.rpcUrls[0]] });

      const error = Object.assign(new Error('response /v2/marker'), {
        code: 'SERVER_ERROR',
        shortMessage: 'server response 401 marker',
        response: { statusCode: 401 },
      });
      mockProviders[0].getBlockNumber.mockRejectedValue(error);
      const failure = provider.getBlockNumber();
      await expect(failure).rejects.toMatchObject({
        message: 'TestProvider: getBlockNumber failed after 3 attempts',
        method: 'getBlockNumber',
        index: 0,
        attempt: 3,
        code: error.code,
        statusCode: 401,
      });
      expect(log.warn).toHaveBeenCalledWith('TestProvider: RPC request failed', {
        method: 'getBlockNumber',
        index: 0,
        attempt: 1,
        code: error.code,
        statusCode: 401,
      });
      expect(JSON.stringify((log.warn as jest.Mock).mock.calls)).not.toContain('marker');
    });

    it('should not failover on non-network errors when autoFailover is false', async () => {
      const provider = new FailoverProvider({ ...config, autoFailover: false });

      mockProviders[0].getBlockNumber
        .mockRejectedValueOnce(new Error('Non-network error'))
        .mockResolvedValueOnce(12345);

      const result = await provider.getBlockNumber();

      expect(result).toBe(12345);
      expect(mockProviders).toHaveLength(1);
    });
  });

  describe('isNetworkError', () => {
    let provider: FailoverProvider;

    beforeEach(() => {
      provider = new FailoverProvider(config);
    });

    it('should identify network errors by message', () => {
      const networkErrors = [
        new Error('network error'),
        new Error('connection error'),
        new Error('timeout'),
        new Error('ECONNREFUSED'),
        new Error('socket hang up'),
        new Error('too many requests'),
      ];

      networkErrors.forEach((error) => {
        expect((provider as any).isNetworkError(error)).toBe(true);
      });
    });

    it('should identify network errors by code', () => {
      const networkErrorCodes = [429, 502, 503, 504, 520, 521, 522, 523, 524];

      networkErrorCodes.forEach((code) => {
        const error = { code, message: 'Error' };
        expect((provider as any).isNetworkError(error)).toBe(true);
      });

      const specialCodes = ['TIMEOUT', 'NETWORK_ERROR', 'SERVER_ERROR'];
      specialCodes.forEach((code) => {
        const error = { code, message: 'Error' };
        expect((provider as any).isNetworkError(error)).toBe(true);
      });
    });

    it('should not identify non-network errors', () => {
      const nonNetworkErrors = [
        new Error('Invalid input'),
        new Error('Validation error'),
        { code: 400, message: 'Bad request' },
        { code: 401, message: 'Unauthorized' },
        { code: 'UNKNOWN_ERROR', message: 0 },
      ];

      nonNetworkErrors.forEach((error) => {
        expect((provider as any).isNetworkError(error)).toBe(false);
      });
    });
  });

  describe('provider methods delegation', () => {
    let provider: FailoverProvider;

    beforeEach(() => {
      provider = new FailoverProvider(config);
    });

    it('should delegate getBlock calls', async () => {
      const blockHash = '0x123';
      const mockBlock = { number: 12345, hash: blockHash };
      mockProviders[0].getBlock.mockResolvedValue(mockBlock);

      const result = await provider.getBlock(blockHash, true);

      expect(result).toBe(mockBlock);
      expect(mockProviders[0].getBlock).toHaveBeenCalledWith(blockHash, true);
    });

    it('should delegate getTransaction calls', async () => {
      const txHash = '0x456';
      const mockTx = { hash: txHash };
      mockProviders[0].getTransaction.mockResolvedValue(mockTx);

      const result = await provider.getTransaction(txHash);

      expect(result).toBe(mockTx);
      expect(mockProviders[0].getTransaction).toHaveBeenCalledWith(txHash);
    });

    it('should delegate getBalance calls', async () => {
      const address = '0x789';
      const balance = BigInt('1000000000000000000');
      mockProviders[0].getBalance.mockResolvedValue(balance);

      const result = await provider.getBalance(address, 'latest');

      expect(result).toBe(balance);
      expect(mockProviders[0].getBalance).toHaveBeenCalledWith(address, 'latest');
    });

    it('should delegate call method', async () => {
      const txRequest = { to: '0x123', data: '0x456' };
      const callResult = '0x789';
      mockProviders[0].call.mockResolvedValue(callResult);

      const result = await provider.call(txRequest, 'latest');

      expect(result).toBe(callResult);
      expect(mockProviders[0].call).toHaveBeenCalledWith({ ...txRequest, blockTag: 'latest' });
    });

    it('should delegate estimateGas calls', async () => {
      const txRequest = { to: '0x123', data: '0x456' };
      const gasEstimate = BigInt('21000');
      mockProviders[0].estimateGas.mockResolvedValue(gasEstimate);

      const result = await provider.estimateGas(txRequest);

      expect(result).toBe(gasEstimate);
      expect(mockProviders[0].estimateGas).toHaveBeenCalledWith(txRequest);
    });

    it('should delegate event handling methods', async () => {
      const event = 'block';
      const listener = jest.fn();

      await provider.on(event, listener);
      expect(mockProviders[0].on).toHaveBeenCalledWith(event, listener);

      await provider.off(event, listener);
      expect(mockProviders[0].off).toHaveBeenCalledWith(event, listener);

      await provider.removeAllListeners(event);
      expect(mockProviders[0].removeAllListeners).toHaveBeenCalledWith(event);
    });
  });

  describe('sleep method', () => {
    it('should resolve after specified time', async () => {
      const provider = new FailoverProvider(config);
      const start = Date.now();

      await (provider as any).sleep(50);

      const elapsed = Date.now() - start;
      expect(elapsed).toBeGreaterThanOrEqual(40); // Allow some variance
    });
  });
});
