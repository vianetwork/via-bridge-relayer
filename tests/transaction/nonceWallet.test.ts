import { ethers } from 'ethers';
import { NonceWalletManager } from '../../src/transaction/nonceWallet';

jest.mock('../../src/utils/config', () => ({
  appConfig: { relayerPrivateKey: process.env.RELAYER_PRIVATE_KEY },
}));

test('workers on the same chain and provider share the same signer', () => {
  const manager = NonceWalletManager.getInstance();
  const provider = { getNetwork: async () => ({ chainId: 270n }) } as any;
  const eth = manager.getL1Wallet(provider);
  const via = manager.getL2Wallet(provider);
  expect(manager.getL1Wallet(provider)).toBe(eth);
  expect(manager.getL2Wallet(provider)).toBe(via);
  expect(manager.getL1Wallet({} as any)).not.toBe(eth);
  expect(manager.getL2Wallet({ ...provider })).not.toBe(via);
});

test('overlapping vault submissions use fresh pending nonces and respect an explicit nonce', async () => {
  const nonces: number[] = [];
  const provider = {
    getNetwork: async () => ({ chainId: 1n }),
    getTransactionCount: async () => 7,
    getFeeData: async () => new ethers.FeeData(1n, null, null),
    send: jest.fn(async () => ethers.toQuantity(7 + nonces.length)),
    broadcastTransaction: async (bytes: string) => {
      const tx = ethers.Transaction.from(bytes);
      nonces.push(tx.nonce);
      return tx;
    },
  };
  const wallet = NonceWalletManager.getInstance().getL1Wallet(provider as any);
  const tx = { to: ethers.ZeroAddress, gasLimit: 21000n, gasPrice: 1n, type: 0 };
  await Promise.all([wallet.sendTransaction(tx), wallet.sendTransaction(tx)]);
  await wallet.sendTransaction({ ...tx, nonce: 0 });
  expect(nonces).toEqual([7, 8, 0]);
  expect(provider.send).toHaveBeenCalledTimes(2);
  expect(provider.send).toHaveBeenCalledWith('eth_getTransactionCount', [
    wallet.address,
    'pending',
  ]);
});

test('a queued vault update cannot enter submission after shutdown', async () => {
  const controller = new AbortController();
  const provider = { send: jest.fn() };
  const wallet = NonceWalletManager.getInstance().getL1Wallet(provider as any, controller.signal);
  const release = await wallet.submissions.acquire();
  const pending = wallet.sendTransaction({});
  controller.abort();
  release();
  await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  expect(provider.send).not.toHaveBeenCalled();
});
