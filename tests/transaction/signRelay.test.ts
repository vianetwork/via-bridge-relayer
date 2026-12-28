import { ethers } from 'ethers';
import * as viaEthers from 'via-ethers';
import { L1NonceWallet, L2NonceWallet } from '../../src/transaction/nonceWallet';
import { FailoverProvider } from '../../src/utils/failoverProvider';

jest.mock('../../src/utils/config', () => ({ appConfig: {} }));

const key = '0x' + '11'.repeat(32);
const to = '0x' + '22'.repeat(20);

// Answers like a node on which one more transaction waits after each send.
function count(provider: any, answers: Record<string, unknown> = {}) {
  let nonce = 7;
  jest.spyOn(provider, '_send').mockImplementation(async (payload: any) =>
    [payload].flat().map(({ id, method, params }) => ({
      id,
      result:
        method === 'eth_getTransactionCount'
          ? ethers.toQuantity(params[1] === 'pending' ? nonce++ : 5)
          : answers[method],
    }))
  );
}

test('Ethereum relays in quick succession count the waiting ones', async () => {
  const provider: any = new FailoverProvider({ rpcUrls: ['http://192.0.2.1:1'] });
  count(provider.currentProvider, {
    eth_chainId: '0x1',
    eth_estimateGas: '0x5208',
    eth_gasPrice: '0x1',
  });
  jest.spyOn(provider, 'getFeeData').mockResolvedValue(new ethers.FeeData(1n, 1n, 1n));
  const wallet = new L1NonceWallet(key, provider);
  const first = await wallet.signRelay({ to, data: '0x' });
  const second = await wallet.signRelay({ to, data: '0x' });
  expect(ethers.Transaction.from(first.signed).nonce).toBe(7);
  expect(ethers.Transaction.from(second.signed).nonce).toBe(8);
  expect(second.hash).toBe(ethers.keccak256(second.signed));
});

test('Via relays in quick succession count the waiting ones', async () => {
  // The options that main.ts uses. The SDK switches its cache off by itself only for a local address.
  const provider = new viaEthers.Provider('http://192.0.2.1:1', undefined, { cacheTimeout: -1 });
  count(provider, {
    eth_chainId: '0x6287',
    zks_estimateFee: {
      gas_limit: '0x7a120',
      gas_per_pubdata_limit: '0x320',
      max_fee_per_gas: '0x3e8',
      max_priority_fee_per_gas: '0x0',
    },
  });
  const wallet = new L2NonceWallet(key, provider);
  const first = await wallet.signRelay({ to, data: '0x' });
  const second = await wallet.signRelay({ to, data: '0x' });
  const sent = viaEthers.types.Transaction.from(second.signed);
  expect(viaEthers.types.Transaction.from(first.signed).nonce).toBe(7);
  expect(sent.nonce).toBe(8);
  expect(sent.type).toBe(113);
  expect(second.hash).toBe(sent.hash);
  provider.destroy();
});

test('a vault update waits until a withdrawal has been sent', async () => {
  const wallet = new L1NonceWallet(key, {} as any);
  const order: string[] = [];
  jest.spyOn(ethers.Wallet.prototype, 'sendTransaction').mockImplementation(async () => {
    order.push('vault update');
    return {} as any;
  });
  const withdrawal = wallet.submissions.runExclusive(async () => {
    await new Promise((resolve) => setTimeout(resolve, 20));
    order.push('withdrawal');
  });
  await Promise.all([withdrawal, wallet.sendTransaction({ to })]);
  expect(order).toEqual(['withdrawal', 'vault update']);
});
