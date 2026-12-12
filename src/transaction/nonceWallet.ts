import { ethers } from 'ethers';
import * as viaEthers from 'via-ethers';
import { Mutex } from 'async-mutex';
import { appConfig } from '../utils/config';

// Ethers may reuse a cached pending count across consecutive broadcasts in one batch.
async function pendingNonce(wallet: ethers.Wallet | viaEthers.Wallet) {
  const { provider, address } = wallet;
  if (provider && 'send' in provider && typeof provider.send === 'function') {
    return ethers.getNumber(await provider.send('eth_getTransactionCount', [address, 'pending']));
  }
  return wallet.getNonce('pending');
}

export class L1NonceWallet extends ethers.Wallet {
  readonly submissions = new Mutex();

  async signRelay(tx: ethers.TransactionRequest) {
    const populated = await this.populateTransaction({ ...tx, nonce: await pendingNonce(this) });
    const signed = await this.signTransaction(populated);
    return { signed, hash: ethers.Transaction.from(signed).hash };
  }

  // Vault updates share the Ethereum account with withdrawal relays.
  override sendTransaction(tx: ethers.TransactionRequest) {
    return this.submissions.runExclusive(async () =>
      super.sendTransaction({ ...tx, nonce: tx.nonce ?? (await pendingNonce(this)) })
    );
  }
}

export class L2NonceWallet extends viaEthers.Wallet {
  readonly submissions = new Mutex();

  async signRelay(tx: ethers.TransactionRequest) {
    const signed = await this.signTransaction({ ...tx, nonce: await pendingNonce(this) });
    return { signed, hash: viaEthers.types.Transaction.from(signed).hash };
  }
}

export class NonceWalletManager {
  private static readonly instance = new NonceWalletManager();
  private l1Wallet?: L1NonceWallet;
  private l2Wallet?: L2NonceWallet;

  private constructor() {}

  static getInstance(): NonceWalletManager {
    return NonceWalletManager.instance;
  }

  getL1Wallet(provider: ethers.Provider): L1NonceWallet {
    if (this.l1Wallet?.provider !== provider) {
      this.l1Wallet = new L1NonceWallet(appConfig.relayerPrivateKey, provider);
    }
    return this.l1Wallet;
  }

  getL2Wallet(provider: viaEthers.Provider): L2NonceWallet {
    if (this.l2Wallet?.provider !== provider) {
      this.l2Wallet = new L2NonceWallet(appConfig.relayerPrivateKey, provider);
    }
    return this.l2Wallet;
  }
}
