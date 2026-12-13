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

  // --- Extended offline coverage (+4 tests) ---

  it('re-activating an already-activated account returns ALREADY_ACTIVATED without preview or broadcast', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '56'.repeat(32));
    const rpc = mockRpc({ nonce: 5n, balance: ethers.parseEther('0.05'), isExist: true });

    const first = await activateOnce(rpc, config, wallet, { broadcast: false });
    const second = await activateOnce(rpc, config, wallet, { broadcast: false });
    assert.equal(first.status, 'ALREADY_ACTIVATED');
    assert.equal(second.status, 'ALREADY_ACTIVATED');
    assert.equal(second.broadcast, false);
  });

  it('reports activated=false and canSelfActivate=false for unactivated zero-balance account', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '57'.repeat(32));
    const rpc = mockRpc({ nonce: 0n, balance: 0n, isExist: false });

    const status = await checkActivation(rpc, config, wallet.address);
    assert.equal(status.activated, false);
    assert.equal(status.hasNonceHistory, false);
    assert.equal(status.canSelfActivate, false);
    assert.match(status.guidance, /does not exist on-chain/i);
  });

  it('skips activation when forceNonceBump=false on nonce > 0 and never returns ACTIVATION_PREVIEW', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '58'.repeat(32));
    const rpc = mockRpc({ nonce: 1n, balance: ethers.parseEther('0.02'), isExist: true });

    const res = await activateOnce(rpc, config, wallet, { broadcast: false, forceNonceBump: false });
    assert.equal(res.status, 'ALREADY_ACTIVATED');
    assert.notEqual(res.status, 'ACTIVATION_PREVIEW');
  });

  it('fails closed (activated=false) when eth_getProof RPC errors on a zero-nonce zero-balance account', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '59'.repeat(32));
    const rpc = mockRpc({ nonce: 0n, balance: 0n, failProof: true });

    const status = await checkActivation(rpc, config, wallet.address);
    assert.equal(status.isExistSource, 'nonce_or_balance_fallback');
    assert.equal(status.existsOnChain, false);
    assert.equal(status.activated, false);
  });
});
