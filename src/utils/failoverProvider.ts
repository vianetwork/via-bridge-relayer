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
    const request = new ethers.FetchRequest(url);
    // Ethers would resend a throttled broadcast unseen, so this loop owns every retry and its count.
    request.retryFunc = async () => false;
    const provider = new ethers.JsonRpcProvider(request, network, {
      staticNetwork: network ?? true,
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
    method: keyof ethers.JsonRpcProvider,
    run: () => Promise<T>
  ): Promise<T> {
    let previousFailure;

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
        const result = await Promise.race([run(), timeoutPromise]);

        // Mark provider as healthy on success
        this.healthStatus[index] = true;

        return result;
      } catch (error) {
        const fields = { ...rpcErrorFields(error), method, index, attempt: attempt + 1 };
        log.warn(`${this.name}: RPC request failed`, fields);
        const broadcast = method === 'broadcastTransaction';
        const lowBalance = broadcast && fields.code === 'INSUFFICIENT_FUNDS';
        if (lowBalance && attempt === 0) {
          throw Object.assign(new Error('Broadcast failed'), fields);
        }
        // A later rejection cannot rule out acceptance of the first broadcast.
        if (!broadcast || attempt === 0) previousFailure = fields;

        const switched =
          this.autoFailover &&
          (lowBalance || this.isNetworkError(error)) &&
          index === this.currentProviderIndex &&
          this.switchToNextProvider();
        if (!switched && attempt < this.maxRetries - 1) {
          await this.sleep(this.retryDelay);
        }
      }
    }

    throw Object.assign(
      new Error(`${this.name}: ${method} failed after ${this.maxRetries} attempts`),
      previousFailure
    );
  }

  /**
   * Check if an error is a network/connection error that should trigger failover
   */
  private isNetworkError(error: unknown): boolean {
    const { message, code } = (error ?? {}) as { message?: unknown; code?: unknown };
    const errorMessage = typeof message === 'string' ? message.toLowerCase() : '';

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
      (typeof code === 'number' && failoverCodes.includes(code)) ||
      code === 'TIMEOUT' ||
      code === 'NETWORK_ERROR' ||
      code === 'SERVER_ERROR'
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
    return this.executeWithFailover('getBlockNumber', () => this.currentProvider.getBlockNumber());
  }

  async getBlock(
    blockHashOrBlockTag: string | number,
    prefetchTxs?: boolean
  ): Promise<ethers.Block | null> {
    return this.executeWithFailover('getBlock', () =>
      this.currentProvider.getBlock(blockHashOrBlockTag, prefetchTxs)
    );
  }

  async getTransaction(txHash: string): Promise<ethers.TransactionResponse | null> {
    return this.executeWithFailover('getTransaction', () =>
      this.currentProvider.getTransaction(txHash)
    );
  }

  async getTransactionReceipt(txHash: string): Promise<ethers.TransactionReceipt | null> {
    return this.executeWithFailover('getTransactionReceipt', () =>
      this.currentProvider.getTransactionReceipt(txHash)
    );
  }

  async getBalance(address: string, blockTag?: ethers.BlockTag): Promise<bigint> {
    return this.executeWithFailover('getBalance', () =>
      this.currentProvider.getBalance(address, blockTag)
    );
  }

  async getCode(address: string, blockTag?: ethers.BlockTag): Promise<string> {
    return this.executeWithFailover('getCode', () =>
      this.currentProvider.getCode(address, blockTag)
    );
  }

  async getStorage(
    address: string,
    position: ethers.BigNumberish,
    blockTag?: ethers.BlockTag
  ): Promise<string> {
    return this.executeWithFailover('getStorage', () =>
      this.currentProvider.getStorage(address, position, blockTag)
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
    return this.executeWithFailover('call', () => this.currentProvider.call(txRequest));
  }

  async estimateGas(transaction: ethers.TransactionRequest): Promise<bigint> {
    return this.executeWithFailover('estimateGas', () =>
      this.currentProvider.estimateGas(transaction)
    );
  }

  async broadcastTransaction(signedTransaction: string): Promise<ethers.TransactionResponse> {
    return this.executeWithFailover('broadcastTransaction', () =>
      this.currentProvider.broadcastTransaction(signedTransaction)
    );
  }

  async getLogs(filter: ethers.Filter | ethers.FilterByBlockHash): Promise<ethers.Log[]> {
    return this.executeWithFailover('getLogs', () => this.currentProvider.getLogs(filter));
  }

  async getNetwork(): Promise<ethers.Network> {
    return this.executeWithFailover('getNetwork', () => this.currentProvider.getNetwork());
  }

  async getFeeData(): Promise<ethers.FeeData> {
    return this.executeWithFailover('getFeeData', () => this.currentProvider.getFeeData());
  }

  async getTransactionCount(address: string, blockTag?: ethers.BlockTag): Promise<number> {
    return this.executeWithFailover('getTransactionCount', () =>
      this.currentProvider.getTransactionCount(address, blockTag)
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
    return this.executeWithFailover('_detectNetwork', () => this.currentProvider._detectNetwork());
  }

  async detectNetwork(): Promise<ethers.Network> {
    return this._detectNetwork();
  }

  // Method to perform a custom RPC call
  async send(method: string, params: unknown[]) {
    return this.executeWithFailover('send', () => this.currentProvider.send(method, params));
  }
}
