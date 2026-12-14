/* eslint-disable no-unused-vars */
import { TransactionRepository } from '../../database/transaction.repository';
import { DepositExecutedRepository } from '../../database/depositExecuted.repository';
import { VaultControllerTransactionRepository } from '../../database/vaultControllerTransaction.repository';
import {
  MessageSentSource,
  WithdrawalSource,
  WithdrawalStateSource,
} from '../../database/interfaces';
import { ContractAddresses, BridgeOrigin } from '../../types/types';
import { ethers } from 'ethers';
import * as viaEthers from 'via-ethers';
import { appConfig } from '../../utils/config';
import { Handler } from './interfaces/handler';
import { L1NonceWallet, L2NonceWallet, NonceWalletManager } from '../nonceWallet';
import { ETHEREUM_BRIDGE_ABI } from '../../contracts/EthereumBridge';
import { VIA_BRIDGE_ABI } from '../../contracts/ViaBridge';
import { L1_BRIDGE_MESSAGE_MANAGER } from '../../contracts/L1BridgeMessageManager';
import { L2_BRIDGE_MESSAGE_MANAGER } from '../../contracts/L2BridgeMessageManager';

export abstract class GlobalHandler implements Handler {
  private readonly nonceWalletManager: NonceWalletManager = NonceWalletManager.getInstance();

  protected readonly transactionBatchSize: number;
  protected readonly startingBlock: number;
  protected readonly destinationStartingBlock: number;
  protected readonly originBlockConfirmations: number;
  protected readonly destinationBlockConfirmations: number;

  protected readonly l1Provider: ethers.Provider;
  protected readonly l2Provider: viaEthers.Provider;

  constructor(
    protected readonly transactionRepository: TransactionRepository,
    protected readonly depositExecutedRepository: DepositExecutedRepository,
    protected readonly messageWithdrawalExecutedRepository: WithdrawalSource,
    protected readonly l1MessageSentRepository: MessageSentSource,
    protected readonly l2MessageSentRepository: MessageSentSource,
    protected readonly vaultControllerTransactionRepository: VaultControllerTransactionRepository,
    protected readonly withdrawalStateUpdatedRepository: WithdrawalStateSource,
    protected readonly contractAddresses: ContractAddresses,
    protected readonly origin: BridgeOrigin,
    protected readonly originProvider: ethers.Provider | viaEthers.Provider,
    protected readonly destinationProvider: ethers.Provider | viaEthers.Provider,
    protected readonly shutdown?: AbortSignal
  ) {
    const ethereum = origin === BridgeOrigin.Ethereum;
    this.l1Provider = ethereum ? originProvider : destinationProvider;
    this.l2Provider = (ethereum ? destinationProvider : originProvider) as viaEthers.Provider;
    this.originBlockConfirmations = ethereum
      ? appConfig.ethWaitBlockConfirmations
      : appConfig.viaWaitBlockConfirmations;
    this.destinationBlockConfirmations = ethereum
      ? appConfig.viaWaitBlockConfirmations
      : appConfig.ethWaitBlockConfirmations;
    this.transactionBatchSize = appConfig.transactionBatchSize;
    this.startingBlock = ethereum ? appConfig.ethStartingBlock : appConfig.viaStartingBlock;
    this.destinationStartingBlock = ethereum
      ? appConfig.viaStartingBlock
      : appConfig.ethStartingBlock;
  }

  abstract handle(): Promise<boolean>;

  protected getL1Wallet(): L1NonceWallet {
    return this.nonceWalletManager.getL1Wallet(this.l1Provider, this.shutdown);
  }

  protected getL2Wallet(): L2NonceWallet {
    return this.nonceWalletManager.getL2Wallet(this.l2Provider);
  }

  protected getDestinationWallet(): L1NonceWallet | L2NonceWallet {
    return this.origin === BridgeOrigin.Ethereum ? this.getL2Wallet() : this.getL1Wallet();
  }

  protected getDestinationBridgeContract() {
    return this.origin === BridgeOrigin.Ethereum
      ? new viaEthers.Contract(this.contractAddresses.viaBridge, VIA_BRIDGE_ABI, this.l2Provider)
      : new ethers.Contract(
          this.contractAddresses.ethereumBridge,
          ETHEREUM_BRIDGE_ABI,
          this.l1Provider
        );
  }

  protected getDestinationMessageManagerContract() {
    return this.origin === BridgeOrigin.Ethereum
      ? new viaEthers.Contract(
          this.contractAddresses.l2BridgeMessageManager,
          L2_BRIDGE_MESSAGE_MANAGER,
          this.l2Provider
        )
      : new ethers.Contract(
          this.contractAddresses.l1BridgeMessageManager,
          L1_BRIDGE_MESSAGE_MANAGER,
          this.l1Provider
        );
  }

  protected async getLastConfirmedBlockNumber(
    provider: ethers.Provider,
    confirmations: number
  ): Promise<number> {
    return (await provider.getBlockNumber()) - confirmations;
  }
}
