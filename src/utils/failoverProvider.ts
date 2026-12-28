import { ethers } from 'ethers';
import { log } from './logger';

export interface FailoverProviderConfig {
  /** Array of RPC URLs to failover between */
  rpcUrls: string[];
  /** Maximum number of retry attempts per RPC URL (default: 3) */
  maxRetries?: number;
  /** Delay between retries in milliseconds (default: 1000) */
  retryDelay?: number;
  /** Timeout for each RPC request in milliseconds (default: 30000) */
  requestTimeout?: number;
  /** Whether to automatically cycle through providers on errors (default: true) */
  autoFailover?: boolean;
  /** Name for logging purposes */
  name?: string;
}

const rpcCodes = new Set<ethers.ErrorCode>([
  'NOT_IMPLEMENTED',
  'UNSUPPORTED_OPERATION',
  'NETWORK_ERROR',
  'SERVER_ERROR',
  'TIMEOUT',
  'BAD_DATA',
  'CANCELLED',
  'BUFFER_OVERRUN',
  'NUMERIC_FAULT',
  'INVALID_ARGUMENT',
  'MISSING_ARGUMENT',
  'UNEXPECTED_ARGUMENT',
  'VALUE_MISMATCH',
  'CALL_EXCEPTION',
  'INSUFFICIENT_FUNDS',
  'NONCE_EXPIRED',
  'REPLACEMENT_UNDERPRICED',
  'TRANSACTION_REPLACED',
  'UNCONFIGURED_NAME',
  'OFFCHAIN_FAULT',
  'ACTION_REJECTED',
]);

export function rpcErrorFields(error: unknown) {
  const { code, response, statusCode, index, attempt } = (error ?? {}) as {
    code?: ethers.ErrorCode;
    response?: ethers.FetchResponse;
    statusCode?: number;
    index?: number;
    attempt?: number;
  };
  const status = response?.statusCode ?? statusCode;
  return {
    code: code && rpcCodes.has(code) ? code : 'UNKNOWN_ERROR',
    ...(typeof status === 'number' && { statusCode: status }),
    ...(typeof index === 'number' && { index }),
    ...(typeof attempt === 'number' && { attempt }),
  };
}

/**
 * A robust ethers provider that automatically fails over to different RPC URLs
 * when the current provider encounters connection issues or errors.
 *
 * This provider maintains full compatibility with ethers.Provider and can be used
 * as a drop-in replacement for JsonRpcProvider while providing enhanced reliability.
 */
export class FailoverProvider extends ethers.AbstractProvider {
  private readonly providers: ethers.JsonRpcProvider[];
  readonly #rpcUrls: string[];
  private currentProviderIndex: number = 0;
  private maxRetries: number;
  private retryDelay: number;
  private requestTimeout: number;
  private autoFailover: boolean;
  private name: string;
  private readonly healthStatus: boolean[];

  constructor(config: FailoverProviderConfig) {
    super();

    if (!config.rpcUrls || config.rpcUrls.length === 0) {
      throw new Error('At least one RPC URL must be provided');
    }

    this.maxRetries = config.maxRetries ?? 3;
    this.retryDelay = config.retryDelay ?? 1000;
    this.requestTimeout = config.requestTimeout ?? 30000;
    this.autoFailover = config.autoFailover ?? true;
    this.name = config.name ?? 'FailoverProvider';

    this.#rpcUrls = [...config.rpcUrls];
    this.providers = [this.createProvider(this.#rpcUrls[0])];
    this.healthStatus = new Array(this.#rpcUrls.length).fill(true);

    log.info(`${this.name}: Initialized with ${this.#rpcUrls.length} RPC endpoints`);
  }

  private createProvider(url: string, network?: ethers.Network) {
    // Without this, two payments within 250 ms get the same nonce.
    const provider = new ethers.JsonRpcProvider(url, network, {
      staticNetwork: network ?? true,
      cacheTimeout: -1,
    });
    provider.pollingInterval = 12000;
    return provider;
  }

  get currentProvider(): ethers.JsonRpcProvider {
    return this.providers[this.currentProviderIndex];
  }

  switchToNextProvider(): boolean {
    const previousIndex = this.currentProviderIndex;
    this.healthStatus[previousIndex] = false;
    if (!this.healthStatus.some(Boolean)) this.healthStatus.fill(true);

    for (let i = 1; i < this.#rpcUrls.length; i++) {
      const nextIndex = (previousIndex + i) % this.#rpcUrls.length;
      if (!this.healthStatus[nextIndex]) continue;
      if (!this.providers[nextIndex]) {
        // A standby without a known network retries chain detection indefinitely on HTTP 401.
        let network: ethers.Network;
        try {
          network = this.providers[0]._network;
        } catch {
          return false;
        }
        this.providers[nextIndex] = this.createProvider(this.#rpcUrls[nextIndex], network);
      }
      this.currentProviderIndex = nextIndex;
      log.warn(`${this.name}: Switched from provider ${previousIndex} to ${nextIndex}`);
      return true;
    }
    return false;
  }

  /**
   * Execute a provider method with automatic failover
   */
  private async executeWithFailover<T>(
    methodName: string,
    method: (provider: ethers.JsonRpcProvider) => Promise<T>
  ): Promise<T> {
    let failure;

    for (let attempt = 0; attempt < this.maxRetries; attempt++) {
      const index = this.currentProviderIndex;
      try {
        // Create a timeout promise
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(() => {
            reject(Object.assign(new Error('RPC request timed out'), { code: 'TIMEOUT' }));
          }, this.requestTimeout);
        });

        // Race between the actual request and timeout
        const result = await Promise.race([method(this.currentProvider), timeoutPromise]);

        // Mark provider as healthy on success
        this.healthStatus[index] = true;

        return result;
      } catch (error) {
        failure = { ...rpcErrorFields(error), method: methodName, index, attempt: attempt + 1 };
        log.warn(`${this.name}: RPC request failed`, failure);

        const switched =
          this.autoFailover &&
          this.isNetworkError(error) &&
          index === this.currentProviderIndex &&
          this.switchToNextProvider();
        if (!switched && attempt < this.maxRetries - 1) {
          await this.sleep(this.retryDelay);
        }
      }
    }

    throw Object.assign(
      new Error(`${this.name}: ${methodName} failed after ${this.maxRetries} attempts`),
      failure
    );
  }

  /**
   * Check if an error is a network/connection error that should trigger failover
   */
  private isNetworkError(error: any): boolean {
    if (!error) return false;

    const errorMessage = error.message?.toLowerCase() || '';
    const errorCode = error.code;

    // Network related errors
    const networkErrors = [
      'network error',
      'connection error',
      'timeout',
      'econnrefused',
      'enotfound',
      'enetunreach',
      'ehostunreach',
      'socket hang up',
      'request timeout',
      'too many requests',
      'service unavailable',
      'bad gateway',
      'gateway timeout',
    ];

    // HTTP status codes that should trigger failover
    const failoverCodes = [429, 502, 503, 504, 520, 521, 522, 523, 524];

    return (
      networkErrors.some((errText) => errorMessage.includes(errText)) ||
      failoverCodes.includes(errorCode) ||
      errorCode === 'TIMEOUT' ||
      errorCode === 'NETWORK_ERROR' ||
      errorCode === 'SERVER_ERROR'
    );
  }

  /**
   * Sleep utility
   */
  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  // Override key ethers.Provider methods to use failover logic

  async getBlockNumber(): Promise<number> {
    return this.executeWithFailover('getBlockNumber', (provider) => provider.getBlockNumber());
  }

  async getBlock(
    blockHashOrBlockTag: string | number,
    prefetchTxs?: boolean
  ): Promise<ethers.Block | null> {
    return this.executeWithFailover('getBlock', (provider) =>
      provider.getBlock(blockHashOrBlockTag, prefetchTxs)
    );
  }

  async getTransaction(txHash: string): Promise<ethers.TransactionResponse | null> {
    return this.executeWithFailover('getTransaction', (provider) =>
      provider.getTransaction(txHash)
    );
  }

  async getTransactionReceipt(txHash: string): Promise<ethers.TransactionReceipt | null> {
    return this.executeWithFailover('getTransactionReceipt', (provider) =>
      provider.getTransactionReceipt(txHash)
    );
  }

  async getBalance(address: string, blockTag?: ethers.BlockTag): Promise<bigint> {
    return this.executeWithFailover('getBalance', (provider) =>
      provider.getBalance(address, blockTag)
    );
  }

  async getCode(address: string, blockTag?: ethers.BlockTag): Promise<string> {
    return this.executeWithFailover('getCode', (provider) => provider.getCode(address, blockTag));
  }

  async getStorage(
    address: string,
    position: ethers.BigNumberish,
    blockTag?: ethers.BlockTag
  ): Promise<string> {
    return this.executeWithFailover('getStorage', (provider) =>
      provider.getStorage(address, position, blockTag)
    );
  }

  async getStorageAt(
    address: string,
    position: ethers.BigNumberish,
    blockTag?: ethers.BlockTag
  ): Promise<string> {
    return this.getStorage(address, position, blockTag);
  }

  async call(transaction: ethers.TransactionRequest, blockTag?: ethers.BlockTag): Promise<string> {
    const txRequest = blockTag ? { ...transaction, blockTag } : transaction;
    return this.executeWithFailover('call', (provider) => provider.call(txRequest));
  }

  async estimateGas(transaction: ethers.TransactionRequest): Promise<bigint> {
    return this.executeWithFailover('estimateGas', (provider) => provider.estimateGas(transaction));
  }

  async broadcastTransaction(signedTransaction: string): Promise<ethers.TransactionResponse> {
    return this.executeWithFailover('broadcastTransaction', (provider) =>
      provider.broadcastTransaction(signedTransaction)
    );
  }

  async getLogs(filter: ethers.Filter | ethers.FilterByBlockHash): Promise<ethers.Log[]> {
    return this.executeWithFailover('getLogs', (provider) => provider.getLogs(filter));
  }

  async getNetwork(): Promise<ethers.Network> {
    return this.executeWithFailover('getNetwork', (provider) => provider.getNetwork());
  }

  async getFeeData(): Promise<ethers.FeeData> {
    return this.executeWithFailover('getFeeData', (provider) => provider.getFeeData());
  }

  async getTransactionCount(address: string, blockTag?: ethers.BlockTag): Promise<number> {
    return this.executeWithFailover('getTransactionCount', (provider) =>
      provider.getTransactionCount(address, blockTag)
    );
  }

  // Event handling methods
  async on(event: ethers.ProviderEvent, listener: ethers.Listener): Promise<this> {
    // Forward to current provider
    this.currentProvider.on(event, listener);
    return this;
  }

  async off(event: ethers.ProviderEvent, listener?: ethers.Listener): Promise<this> {
    // Forward to current provider
    this.currentProvider.off(event, listener);
    return this;
  }

  async removeAllListeners(event?: ethers.ProviderEvent): Promise<this> {
    // Forward to current provider
    this.currentProvider.removeAllListeners(event);
    return this;
  }

  // Make it compatible with contract creation and wallet connection
  async _detectNetwork(): Promise<ethers.Network> {
    return this.executeWithFailover('_detectNetwork', (provider) => provider._detectNetwork());
  }

  async detectNetwork(): Promise<ethers.Network> {
    return this._detectNetwork();
  }

  // Method to perform a custom RPC call
  async send(method: string, params: Array<any>): Promise<any> {
    return this.executeWithFailover('send', (provider) => provider.send(method, params));
  }
}
