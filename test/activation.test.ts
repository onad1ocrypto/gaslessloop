import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { loadConfig } from '../src/core/config.js';
import { activateOnce, checkActivation } from '../src/core/activation.js';
import type { RpcClient } from '../src/core/rpc.js';

function mockRpc(state: { nonce: bigint; balance: bigint; isExist?: boolean; failProof?: boolean }): RpcClient {
  return {
    async call<T = unknown>(method: string): Promise<T> {
      if (method === 'eth_getTransactionCount') return ethers.toQuantity(state.nonce) as T;
      if (method === 'eth_getBalance') return ethers.toQuantity(state.balance) as T;
      if (method === 'eth_gasPrice') return ethers.toQuantity(10_000_000_000n) as T;
      if (method === 'eth_getProof') {
        if (state.failProof) throw new Error('method not supported');
        return {
          isExist: state.isExist ?? false,
          nonce: ethers.toQuantity(state.nonce),
          balance: ethers.toQuantity(state.balance),
        } as T;
      }
      throw new Error(`unexpected method ${method}`);
    },
    async checkPendingCap() {
      return { latestNonce: state.nonce, pendingNonce: state.nonce, inFlightCount: 0n, cap: 64n, nearCap: false, atCap: false };
    },
    getCallCount: () => 0,
    destroy: () => undefined,
  };
}

describe('core/activation — eth_getProof + nonce + dry-run activation', () => {
  it('detects an unactivated zero-balance account via eth_getProof', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '55'.repeat(32));
    const rpc = mockRpc({ nonce: 0n, balance: 0n, isExist: false });

    const status = await checkActivation(rpc, config, wallet.address);
    assert.equal(status.activated, false);
    assert.equal(status.existsOnChain, false);
    assert.equal(status.isExistSource, 'eth_getProof');
    assert.equal(status.canSelfActivate, false);

    const res = await activateOnce(rpc, config, wallet, { broadcast: false });
    assert.equal(res.status, 'INSUFFICIENT_FUNDS');
  });

  it('skips activation when account already exists on-chain with nonce > 0', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '55'.repeat(32));
    const rpc = mockRpc({ nonce: 3n, balance: ethers.parseEther('0.01'), isExist: true });

    const res = await activateOnce(rpc, config, wallet, { broadcast: false });
    assert.equal(res.status, 'ALREADY_ACTIVATED');
  });

  it('returns ACTIVATION_PREVIEW in dry-run when forceNonceBump=true on funded nonce-0 account', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '55'.repeat(32));
    const rpc = mockRpc({ nonce: 0n, balance: ethers.parseEther('0.01'), failProof: true });

    const status = await checkActivation(rpc, config, wallet.address);
    assert.equal(status.isExistSource, 'nonce_or_balance_fallback');
    assert.equal(status.canSelfActivate, true);

    const res = await activateOnce(rpc, config, wallet, { broadcast: false, forceNonceBump: true });
    assert.equal(res.status, 'ACTIVATION_PREVIEW');
    assert.equal(res.broadcast, false);
  });
});
