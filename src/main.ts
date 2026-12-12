import 'reflect-metadata';
// Entity decorators capture the subgraph schemas at import time.
import { appConfig } from './utils/config';
import { gracefulShutdown } from './utils/gracefulShutdown';
import { ContractAddresses } from './types/types';
import { TransactionService } from './transaction/transaction.service';
import { TransactionRepository } from './database/transaction.repository';
import { log } from './utils/logger';
import { ethers } from 'ethers';
import * as viaEthers from 'via-ethers';
import { DepositExecutedRepository } from './database/depositExecuted.repository';
import { MessageWithdrawalExecutedRepository } from './database/messageWithdrawalExecuted.repository';
import { MessageSentRepository } from './database/messageSent.repository';
import { L1MessageSent, L2MessageSent } from './entities';
import { VaultControllerTransactionRepository } from './database/vaultControllerTransaction.repository';
import { relayerDataSource, graphDataSource } from './database/typeorm.config';
import { ProviderFactory } from './utils/providerFactory';
import { rpcErrorFields } from './utils/failoverProvider';
import { MessageSentSource, WithdrawalSource, WithdrawalStateSource } from './database/interfaces';
import { GraphQLClient } from './graphql/graphqlClient';
import { SubgraphRepository } from './graphql/subgraph.repository';

async function main() {
  log.info('🚀 Blockchain Bridge Monitor - Bridge Events (with Failover Providers)');
  log.info('='.repeat(60));

  // Log the configuration source and values
  log.info('📋 Configuration validation: ✅ All required variables present and valid');

  let transactionService: TransactionService | null = null;
  try {
    log.info('🔄 Creating failover providers...');

    // ETH Provider with failover
    const ethProvider = ProviderFactory.createFromConfig({
      primary: appConfig.ethUrl,
      fallbacks: appConfig.ethFallbackUrls,
      name: 'ETH-Provider',
      maxRetries: 3,
      retryDelay: 1000,
      requestTimeout: 30000,
    });

    // Via Provider - use viaEthers.Provider for proper L2 transaction support
    const viaProvider = new viaEthers.Provider(appConfig.viaUrl);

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

    const transactionRepository = new TransactionRepository();
    const depositExecutedRepository = new DepositExecutedRepository();
    const l2MessageSentRepository = new MessageSentRepository(L2MessageSent);
    const vaultControllerTransactionRepository = new VaultControllerTransactionRepository();

    await transactionRepository.connect();
    await depositExecutedRepository.connect();
    await l2MessageSentRepository.connect();
    await vaultControllerTransactionRepository.connect();

    let l1MessageSentRepository: MessageSentSource;
    let messageWithdrawalExecutedRepository: WithdrawalSource;
    let withdrawalStateUpdatedRepository: WithdrawalStateSource;
    if (appConfig.useTheGraphForL1) {
      log.info('📊 Using The Graph API for L1 data');
      const subgraph = new SubgraphRepository(
        new GraphQLClient({
          endpoint: appConfig.theGraphL1Endpoint!,
          apiKey: appConfig.theGraphApiKey,
          retryAttempts: appConfig.theGraphRetryAttempts,
          retryDelay: appConfig.theGraphRetryDelay,
          requestTimeout: appConfig.theGraphRequestTimeout,
        })
      );
      l1MessageSentRepository = subgraph;
      messageWithdrawalExecutedRepository = subgraph;
      withdrawalStateUpdatedRepository = subgraph;
    } else {
      const messages = new MessageSentRepository(L1MessageSent);
      const withdrawals = new MessageWithdrawalExecutedRepository();
      await messages.connect();
      await withdrawals.connect();
      l1MessageSentRepository = messages;
      messageWithdrawalExecutedRepository = withdrawals;
      withdrawalStateUpdatedRepository = vaultControllerTransactionRepository;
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

      transactionService.startWorkers();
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

    const shutdown = gracefulShutdown(
      async () => (transactionService ? transactionService.stopWorkers() : true),
      [relayerDataSource, graphDataSource].map((source) => async () => {
        if (source.isInitialized) await source.destroy();
      })
    );

    // Handle shutdown signals
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGHUP', () => shutdown('SIGHUP'));

    // Handle uncaught exceptions
    process.on('uncaughtException', (error) => {
      log.error('❌ Uncaught Exception:', error);
      void shutdown('uncaughtException');
    });

    process.on('unhandledRejection', (reason, promise) => {
      log.error('❌ Unhandled Rejection at:', { promise, reason });
      void shutdown('unhandledRejection');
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
