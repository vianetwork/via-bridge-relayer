import 'reflect-metadata';
import { ContractAddresses } from './types/types';
import { TransactionService } from './transaction/transaction.service';
import { TransactionRepository } from './database/transaction.repository';
import { log } from './utils/logger';
import { ethers } from 'ethers';
import * as viaEthers from 'via-ethers';
import { DepositExecutedRepository } from './database/depositExecuted.repository';
import { MessageWithdrawalExecutedRepository } from './database/messageWithdrawalExecuted.repository';
import { L1MessageSentRepository } from './database/l1MessageSent.repository';
import { L2MessageSentRepository } from './database/l2MessageSent.repository';
import { VaultControllerTransactionRepository } from './database/vaultControllerTransaction.repository';
import { relayerDataSource, graphDataSource } from './database/typeorm.config';
import { ProviderFactory } from './utils/providerFactory';
import { rpcErrorFields } from './utils/failoverProvider';
import { appConfig } from './utils/config';
import {
  IL1MessageSentRepository,
  IMessageWithdrawalExecutedRepository,
  IWithdrawalStateUpdatedRepository,
} from './database/interfaces';
import {
  GraphQLClient,
  L1MessageSentGraphQLRepository,
  MessageWithdrawalExecutedGraphQLRepository,
  WithdrawalStateUpdatedGraphQLRepository,
} from './graphql';

async function main() {
  log.info('🚀 Blockchain Bridge Monitor - Bridge Events (with Failover Providers)');
  log.info('='.repeat(60));

  // Log the configuration source and values
  log.info('📋 Configuration validation: ✅ All required variables present and valid');

  let transactionService: TransactionService | null = null;
  let transactionRepository: TransactionRepository | null = null;
  let depositExecutedRepository: DepositExecutedRepository | null = null;
  let messageWithdrawalExecutedRepository: IMessageWithdrawalExecutedRepository | null = null;
  let l1MessageSentRepository: IL1MessageSentRepository | null = null;
  let l2MessageSentRepository: L2MessageSentRepository | null = null;
  let vaultControllerTransactionRepository: VaultControllerTransactionRepository | null = null;
  let withdrawalStateUpdatedRepository: IWithdrawalStateUpdatedRepository | null = null;
  let ethProvider: ethers.Provider | null = null;
  let viaProvider: viaEthers.Provider | null = null;
  let graphqlClient: GraphQLClient | null = null;

  try {
    log.info('🔄 Creating failover providers...');

    // ETH Provider with failover
    ethProvider = ProviderFactory.createFromConfig({
      primary: appConfig.ethUrl,
      fallbacks: appConfig.ethFallbackUrls,
      name: 'ETH-Provider',
      maxRetries: 3,
      retryDelay: 1000,
      requestTimeout: 30000,
    });

    // Via Provider - use viaEthers.Provider for proper L2 transaction support
    // Without the cache option, two payments within 250 ms get the same nonce.
    viaProvider = new viaEthers.Provider(appConfig.viaUrl, undefined, { cacheTimeout: -1 });

    log.info('🔍 Testing provider connectivity...');

    const checkHead = async (chain: string, provider: ethers.Provider) => {
      try {
        const block = await provider.getBlockNumber();
        log.info(`✅ ${chain} Provider connected - Block: ${block}`);
      } catch (error) {
        throw Object.assign(new Error('Provider connectivity test failed'), {
          chain,
          method: 'getBlockNumber',
          ...rpcErrorFields(error),
        });
      }
    };
    await Promise.all([checkHead('Ethereum', ethProvider), checkHead('Via', viaProvider)]);

    // Initialize database connections
    log.info('🔄 Initializing database connections...');

    // Initialize relayer DataSource
    log.info('🔄 Connecting to relayer database...');
    if (!relayerDataSource.isInitialized) {
      await relayerDataSource.initialize();
    }
    log.info('✅ Relayer database connected');

    // Initialize graph DataSource for L2 (and L1 if not using The Graph API)
    if (appConfig.useTheGraphForL1) {
      log.info('📊 Using The Graph API for L1 data');

      // Create GraphQL client for L1 data
      graphqlClient = new GraphQLClient({
        endpoint: appConfig.theGraphL1Endpoint!,
        apiKey: appConfig.theGraphApiKey,
        retryAttempts: appConfig.theGraphRetryAttempts,
        retryDelay: appConfig.theGraphRetryDelay,
        requestTimeout: appConfig.theGraphRequestTimeout,
      });

      // Create GraphQL-based repositories for L1
      l1MessageSentRepository = new L1MessageSentGraphQLRepository(graphqlClient);
      messageWithdrawalExecutedRepository = new MessageWithdrawalExecutedGraphQLRepository(
        graphqlClient
      );
      withdrawalStateUpdatedRepository = new WithdrawalStateUpdatedGraphQLRepository(graphqlClient);

      // Connect GraphQL repositories (lightweight, just marks as connected)
      await l1MessageSentRepository.connect();
      await messageWithdrawalExecutedRepository.connect();
      await withdrawalStateUpdatedRepository.connect();
      log.info('✅ GraphQL repositories for L1 initialized');
    }

    // Initialize graph DataSource for L2 data (always needed)
    // Also initialize for L1 if not using The Graph API
    log.info('🔄 Connecting to graph database...');
    if (appConfig.isGraphDatabaseSeparate()) {
      log.info('📊 Graph database is configured separately');
    } else {
      log.info('📊 Graph database shares connection with relayer database');
    }
    if (!graphDataSource.isInitialized) {
      await graphDataSource.initialize();
    }
    log.info('✅ Graph database connected');

    // Initialize database repositories
    transactionRepository = new TransactionRepository();
    depositExecutedRepository = new DepositExecutedRepository();
    l2MessageSentRepository = new L2MessageSentRepository();
    vaultControllerTransactionRepository = new VaultControllerTransactionRepository();

    // If not using The Graph for L1, create TypeORM repositories
    if (!appConfig.useTheGraphForL1) {
      l1MessageSentRepository = new L1MessageSentRepository();
      messageWithdrawalExecutedRepository = new MessageWithdrawalExecutedRepository();
      withdrawalStateUpdatedRepository = vaultControllerTransactionRepository;
    }

    // Connect all repositories (they will use their respective pre-initialized DataSources)
    await transactionRepository.connect();
    await depositExecutedRepository.connect();
    await l2MessageSentRepository.connect();
    await vaultControllerTransactionRepository.connect();

    // Connect TypeORM L1 repositories if not using The Graph
    if (!appConfig.useTheGraphForL1) {
      await (l1MessageSentRepository as L1MessageSentRepository).connect();
      await (messageWithdrawalExecutedRepository as MessageWithdrawalExecutedRepository).connect();
    }
    log.info('✅ All repository connections established');

    if (appConfig.ethereumBridgeAddress || appConfig.viaBridgeAddress) {
      log.info('🔄 Starting Transaction Service with Failover Providers...');
      const contractAddresses: ContractAddresses = {
        ethereumBridge: appConfig.ethereumBridgeAddress,
        viaBridge: appConfig.viaBridgeAddress,
        l1BridgeMessageManager: appConfig.l1BridgeMessageManagerAddress,
        l2BridgeMessageManager: appConfig.l2BridgeMessageManagerAddress,
      };

      // Verify all repositories are initialized
      if (
        !transactionRepository ||
        !depositExecutedRepository ||
        !messageWithdrawalExecutedRepository ||
        !l1MessageSentRepository ||
        !l2MessageSentRepository ||
        !vaultControllerTransactionRepository ||
        !withdrawalStateUpdatedRepository
      ) {
        throw new Error('Failed to initialize all required repositories');
      }

      transactionService = new TransactionService(
        ethProvider,
        viaProvider,
        contractAddresses,
        transactionRepository,
        depositExecutedRepository,
        messageWithdrawalExecutedRepository,
        l1MessageSentRepository,
        l2MessageSentRepository,
        vaultControllerTransactionRepository,
        withdrawalStateUpdatedRepository,
        Number(appConfig.workerPollingInterval)
      );

      await transactionService.startWorkers();
      log.info('✅ Transaction Service started successfully with failover capabilities');
    } else {
      log.warn('⚠️  Transaction Service not started - missing bridge addresses');
    }

    if (!appConfig.ethereumBridgeAddress && !appConfig.viaBridgeAddress) {
      log.error(
        '❌ No bridge addresses configured. Please set ETHEREUM_BRIDGE_ADDRESS and/or VIA_BRIDGE_ADDRESS'
      );
      process.exit(1);
    }

    // Set up graceful shutdown with guard to prevent double execution
    let isShuttingDown = false;
    const gracefulShutdown = async (signal: string) => {
      if (isShuttingDown) {
        log.info(`📴 Shutdown already in progress, ignoring ${signal}...`);
        return;
      }
      isShuttingDown = true;
      log.info(`📴 Received ${signal}. Starting graceful shutdown...`);

      try {
        if (transactionService) {
          log.info('🔄 Stopping Transaction Service...');
          await transactionService.stopWorkers();
          log.info('✅ Transaction Service stopped');
        }

        // Close relayer DataSource (handles all relayer repositories)
        if (relayerDataSource.isInitialized) {
          log.info('🔄 Closing relayer database connection...');
          await relayerDataSource.destroy();
          log.info('✅ Relayer database connection closed');
        }

        // Close graph DataSource (handles all graph repositories)
        if (graphDataSource.isInitialized) {
          log.info('🔄 Closing graph database connection...');
          await graphDataSource.destroy();
          log.info('✅ Graph database connection closed');
        }

        log.info('✅ Graceful shutdown completed');
        process.exit(0);
      } catch (error) {
        log.error('❌ Error during graceful shutdown:', error);
        process.exit(1);
      }
    };

    // Handle shutdown signals
    process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
    process.on('SIGINT', () => gracefulShutdown('SIGINT'));
    process.on('SIGHUP', () => gracefulShutdown('SIGHUP'));

    // Handle uncaught exceptions
    process.on('uncaughtException', (error) => {
      log.error('❌ Uncaught Exception:', error);
      gracefulShutdown('uncaughtException');
    });

    process.on('unhandledRejection', (reason, promise) => {
      log.error('❌ Unhandled Rejection at:', { promise, reason });
      gracefulShutdown('unhandledRejection');
    });

    log.info('🎯 Bridge Monitor is running with failover providers...');
    log.info('📡 Monitoring blockchain events and processing transactions...');

    // Keep the process alive
    process.on('beforeExit', () => {
      log.info('📴 Process is about to exit...');
    });
  } catch (error) {
    log.error('💥 Failed to start Bridge Monitor:', error);

    // Attempt to cleanup on error - close DataSources directly
    try {
      if (relayerDataSource.isInitialized) {
        await relayerDataSource.destroy();
      }
      if (graphDataSource.isInitialized) {
        await graphDataSource.destroy();
      }
    } catch (cleanupError) {
      log.error('❌ Error during cleanup:', cleanupError);
    }

    process.exit(1);
  }
}

// Start the application
main().catch((error) => {
  log.error('💥 Critical error in main():', error);
  process.exit(1);
});
