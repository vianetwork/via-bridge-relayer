import { setTimeout as delay } from 'node:timers/promises';
import logger from '../utils/logger';

export interface GraphQLClientConfig {
  endpoint: string;
  apiKey?: string;
  retryAttempts?: number;
  retryDelay?: number;
  requestTimeout?: number;
}

const networkCodes = new Set([
  'ECONNREFUSED',
  'ECONNRESET',
  'ENOTFOUND',
  'EAI_AGAIN',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
]);
const permanentGraphCodes = new Set([
  'GRAPHQL_PARSE_FAILED',
  'GRAPHQL_VALIDATION_FAILED',
  'BAD_USER_INPUT',
  'UNAUTHENTICATED',
  'FORBIDDEN',
]);
const transientGraphCodes = new Set(['INTERNAL_SERVER_ERROR', 'RATE_LIMITED']);

const knownCode = (codes: ReadonlySet<string>, code?: string) =>
  code && codes.has(code) ? code : undefined;

type Category =
  | 'Network error'
  | 'Request timeout'
  | 'HTTP error'
  | 'Invalid response'
  | 'GraphQL error';

export class GraphQLClientError extends Error {
  readonly method = 'POST';
  attempt = 1;
  readonly category: Category;
  readonly statusCode?: number;
  readonly code?: string;

  constructor(category: Category, statusCode?: number, code?: string) {
    super(code ? `${category}: ${code}` : category);
    this.name = 'GraphQLClientError';
    this.stack = undefined;
    this.category = category;
    this.statusCode = statusCode;
    this.code = code;
  }

  get logFields() {
    const { method, category, code, statusCode, attempt } = this;
    return { method, category, code, statusCode, attempt };
  }
}

export class GraphQLClient {
  private readonly config: GraphQLClientConfig;

  constructor(config: GraphQLClientConfig) {
    this.config = config;
  }

  query(query: string, variables?: Record<string, unknown>): Promise<Record<string, unknown>>;
  query<T>(
    query: string,
    variables: Record<string, unknown>,
    decode: (data: Record<string, unknown>) => T
  ): Promise<T>;
  async query(
    query: string,
    variables?: Record<string, unknown>,
    decode: (data: Record<string, unknown>) => unknown = (data) => data
  ): Promise<unknown> {
    const { retryAttempts = 3, retryDelay = 1000 } = this.config;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.executeQuery(query, variables, decode);
      } catch (error) {
        const failure =
          error instanceof GraphQLClientError ? error : new GraphQLClientError('Network error');
        failure.attempt = attempt;
        const { code, statusCode } = failure;
        const clientError = statusCode !== undefined && statusCode >= 400 && statusCode < 500;
        if (
          attempt >= retryAttempts ||
          knownCode(permanentGraphCodes, code) ||
          (clientError && statusCode !== 408 && statusCode !== 429)
        ) {
          throw failure;
        }
        logger.warn('Retrying GraphQL query', failure.logFields);
        await delay(retryDelay * attempt);
      }
    }
  }

  private async executeQuery(
    query: string,
    variables: Record<string, unknown> | undefined,
    decode: (data: Record<string, unknown>) => unknown
  ) {
    const { endpoint, apiKey, requestTimeout = 30000 } = this.config;
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (apiKey) headers.Authorization = `Bearer ${apiKey}`;

    let status: number | undefined;
    try {
      const response = await globalThis.fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({ query, variables }),
        signal: globalThis.AbortSignal.timeout(Math.trunc(requestTimeout)),
      });
      if (Number.isInteger(response.status)) status = response.status;
      if (!response.ok) {
        await response.body?.cancel().catch(() => undefined);
        throw new GraphQLClientError('HTTP error', status);
      }

      const json = (await response.json()) as {
        data?: Record<string, unknown>;
        errors?: { extensions?: { code?: string } }[];
      };
      if (Array.isArray(json?.errors) && json.errors.length) {
        const codes = json.errors.map((error) => error?.extensions?.code);
        const code =
          codes.find((c) => knownCode(permanentGraphCodes, c)) ??
          codes.find((c) => knownCode(transientGraphCodes, c));
        throw new GraphQLClientError('GraphQL error', status, code);
      }
      if (
        !json?.data ||
        typeof json.data !== 'object' ||
        Array.isArray(json.data) ||
        (json.errors && !Array.isArray(json.errors))
      ) {
        throw new GraphQLClientError('Invalid response', status);
      }
      return decode(json.data);
    } catch (error) {
      if (error instanceof GraphQLClientError) throw error;
      const { name, cause } = (error ?? {}) as { name?: string; cause?: NodeJS.ErrnoException };
      if (name === 'TimeoutError' || name === 'AbortError')
        throw new GraphQLClientError('Request timeout', status);
      if (status !== undefined) throw new GraphQLClientError('Invalid response', status);
      const code = knownCode(networkCodes, cause?.code);
      throw new GraphQLClientError('Network error', undefined, code);
    }
  }
}
