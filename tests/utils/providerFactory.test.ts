import { ProviderFactory } from '../../src/utils/providerFactory';
import { FailoverProvider } from '../../src/utils/failoverProvider';

jest.mock('../../src/utils/failoverProvider', () => ({ FailoverProvider: jest.fn() }));

// Mock logger
jest.mock('../../src/utils/logger', () => ({
  log: {
    info: jest.fn(),
    warn: jest.fn(),
    error: jest.fn(),
  },
}));

describe('ProviderFactory', () => {
  beforeEach(() => {
    (FailoverProvider as jest.Mock).mockImplementation(() => ({ isFailoverProvider: true }));
  });

  describe('createFailoverProvider', () => {
    it('should create FailoverProvider with default options', () => {
      const urls = ['http://rpc1.com', 'http://rpc2.com'];
      
      const provider = ProviderFactory.createFailoverProvider(urls);
      
      expect(FailoverProvider).toHaveBeenCalledWith({
        rpcUrls: urls,
        maxRetries: 3,
        retryDelay: 1000,
        requestTimeout: 30000,
        autoFailover: true,
      });
      expect((provider as any).isFailoverProvider).toBe(true);
    });

    it('should create FailoverProvider with custom options', () => {
      const urls = ['http://rpc1.com', 'http://rpc2.com'];
      const options = {
        maxRetries: 5,
        retryDelay: 2000,
        requestTimeout: 60000,
        autoFailover: false,
        name: 'CustomProvider',
      };
      
      const provider = ProviderFactory.createFailoverProvider(urls, options);
      
      expect(FailoverProvider).toHaveBeenCalledWith({
        rpcUrls: urls,
        maxRetries: 5,
        retryDelay: 2000,
        requestTimeout: 60000,
        autoFailover: false,
        name: 'CustomProvider',
      });
    });

    it('should override only specified options', () => {
      const urls = ['http://rpc1.com'];
      const options = { maxRetries: 10 };
      
      ProviderFactory.createFailoverProvider(urls, options);
      
      expect(FailoverProvider).toHaveBeenCalledWith({
        rpcUrls: urls,
        maxRetries: 10,
        retryDelay: 1000,
        requestTimeout: 30000,
        autoFailover: true,
      });
    });
  });

  describe('createFromUrlString', () => {
    it('should parse comma-separated URLs', () => {
      const urlString = 'http://rpc1.com,http://rpc2.com,http://rpc3.com';
      
      const provider = ProviderFactory.createFromUrlString(urlString);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          rpcUrls: ['http://rpc1.com', 'http://rpc2.com', 'http://rpc3.com'],
        })
      );
    });

    it('should handle URLs with whitespace', () => {
      const urlString = ' http://rpc1.com , http://rpc2.com , http://rpc3.com ';
      
      const provider = ProviderFactory.createFromUrlString(urlString);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          rpcUrls: ['http://rpc1.com', 'http://rpc2.com', 'http://rpc3.com'],
        })
      );
    });

    it('should filter out empty URLs', () => {
      const urlString = 'http://rpc1.com,,http://rpc2.com,';
      
      const provider = ProviderFactory.createFromUrlString(urlString);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          rpcUrls: ['http://rpc1.com', 'http://rpc2.com'],
        })
      );
    });

    it('should throw error for empty URL string', () => {
      expect(() => ProviderFactory.createFromUrlString('')).toThrow('No valid RPC URLs provided');
      expect(() => ProviderFactory.createFromUrlString(' , , ')).toThrow('No valid RPC URLs provided');
    });

    it('should warn when only one URL is provided', () => {
      const { log } = require('../../src/utils/logger');
      
      ProviderFactory.createFromUrlString('http://rpc1.com');
      
      expect(log.warn).toHaveBeenCalledWith('Only one RPC URL provided, failover capabilities will be limited');
    });

    it('should pass options to createFailoverProvider', () => {
      const urlString = 'http://rpc1.com,http://rpc2.com';
      const options = { maxRetries: 5, name: 'TestProvider' };
      
      ProviderFactory.createFromUrlString(urlString, options);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          maxRetries: 5,
          name: 'TestProvider',
        })
      );
    });
  });

  describe('createOptimalProvider', () => {
    it('should create FailoverProvider for single URL', () => {
      const { log } = require('../../src/utils/logger');
      const primaryUrl = 'http://user:marker@rpc1.com/v2/marker?marker';
      
      const provider = ProviderFactory.createOptimalProvider(primaryUrl);
      
      expect(FailoverProvider).toHaveBeenCalledWith(expect.objectContaining({ rpcUrls: [primaryUrl] }));
      expect((provider as any).isFailoverProvider).toBe(true);
      expect(JSON.stringify(log.info.mock.calls)).not.toContain('marker');
    });

    it('should create FailoverProvider for multiple URLs', () => {
      const { log } = require('../../src/utils/logger');
      const primaryUrl = 'http://rpc1.com';
      const fallbackUrls = ['http://rpc2.com', 'http://rpc3.com'];
      
      const provider = ProviderFactory.createOptimalProvider(primaryUrl, fallbackUrls);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          rpcUrls: [primaryUrl, ...fallbackUrls],
        })
      );
      expect((provider as any).isFailoverProvider).toBe(true);
      expect(log.info).toHaveBeenCalledWith('Creating FailoverProvider with 3 endpoints');
    });

    it('should filter out empty fallback URLs', () => {
      const primaryUrl = 'http://rpc1.com';
      const fallbackUrls = ['http://rpc2.com', '', '  ', 'http://rpc3.com'];
      
      ProviderFactory.createOptimalProvider(primaryUrl, fallbackUrls);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          rpcUrls: ['http://rpc1.com', 'http://rpc2.com', 'http://rpc3.com'],
        })
      );
    });

    it('should create FailoverProvider when all fallbacks are empty', () => {
      const primaryUrl = 'http://rpc1.com';
      const fallbackUrls = ['', '  ', null as any, undefined as any];
      
      const provider = ProviderFactory.createOptimalProvider(primaryUrl, fallbackUrls);
      
      expect(FailoverProvider).toHaveBeenCalledWith(expect.objectContaining({ rpcUrls: [primaryUrl] }));
      expect((provider as any).isFailoverProvider).toBe(true);
    });

    it('should pass options to FailoverProvider', () => {
      const primaryUrl = 'http://rpc1.com';
      const fallbackUrls = ['http://rpc2.com'];
      const options = { maxRetries: 5, name: 'OptimalProvider' };
      
      ProviderFactory.createOptimalProvider(primaryUrl, fallbackUrls, options);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          maxRetries: 5,
          name: 'OptimalProvider',
        })
      );
    });
  });

  describe('createFromConfig', () => {
    it('should create provider with minimal config', () => {
      const config = { primary: 'http://rpc1.com' };
      
      ProviderFactory.createFromConfig(config);
      
      expect(FailoverProvider).toHaveBeenCalledWith(expect.objectContaining({ rpcUrls: [config.primary] }));
    });

    it('should create FailoverProvider with fallbacks', () => {
      const config = {
        primary: 'http://rpc1.com',
        fallbacks: ['http://rpc2.com', 'http://rpc3.com'],
      };
      
      ProviderFactory.createFromConfig(config);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          rpcUrls: ['http://rpc1.com', 'http://rpc2.com', 'http://rpc3.com'],
        })
      );
    });

    it('should pass all config options', () => {
      const config = {
        primary: 'http://rpc1.com',
        fallbacks: ['http://rpc2.com'],
        name: 'ConfigProvider',
        maxRetries: 10,
        retryDelay: 5000,
        requestTimeout: 120000,
      };
      
      ProviderFactory.createFromConfig(config);
      
      expect(FailoverProvider).toHaveBeenCalledWith(
        expect.objectContaining({
          name: 'ConfigProvider',
          maxRetries: 10,
          retryDelay: 5000,
          requestTimeout: 120000,
        })
      );
    });

    it('should handle undefined fallbacks', () => {
      const config = {
        primary: 'http://rpc1.com',
        name: 'TestProvider',
      };
      
      ProviderFactory.createFromConfig(config);
      
      expect(FailoverProvider).toHaveBeenCalledWith(expect.objectContaining({ rpcUrls: [config.primary] }));
    });
  });
});