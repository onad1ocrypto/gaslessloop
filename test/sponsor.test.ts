import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { loadConfig } from '../src/core/config.js';
import {
  TOPIC_CHALLENGE_QUOTA_RESERVED,
  inspectTransactionForensics,
  sizeSponsoredGas,
  type StateSnapshot,
} from '../src/core/sponsor.js';
import type { RpcClient } from '../src/core/rpc.js';

describe('core/sponsor — gas sizing (+20%) and 3-layer fee attribution', () => {
  it('computes ceil(estimate * 1.20) gasLimit and upfront reserve correctly', async () => {
    const config = await loadConfig();
    const rpc: RpcClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === 'eth_getBlockByNumber') return { baseFeePerGas: ethers.toQuantity(10_000_000_000n) } as T;
        if (method === 'eth_gasPrice') return ethers.toQuantity(10_000_000_000n) as T;
        if (method === 'eth_call') {
          return ethers.AbiCoder.defaultAbiCoder().encode(['uint64'], [300_000n]) as T;
        }
        if (method === 'eth_estimateGas') return ethers.toQuantity(55_001n) as T;
        throw new Error(`unexpected ${method}`);
      },
      async checkPendingCap() {
        return { latestNonce: 0n, pendingNonce: 0n, inFlightCount: 0n, cap: 64n, nearCap: false, atCap: false };
      },
      getCallCount: () => 0,
      destroy: () => undefined,
    };

    const plan = await sizeSponsoredGas(rpc, config, {
      from: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
      to: config.contracts.referenceApp,
      payer: config.contracts.challengeSponsor,
    });
    // ceil(55001 * 1.20) = ceil(66001.2) = 66002
    assert.equal(plan.estimatedGas, 55_001n);
    assert.equal(plan.gasLimit, 66_002n);
    assert.equal(plan.bufferPercent, 20);
    assert.equal(plan.upfrontReserveWei, 66_002n * 10_000_000_000n);
  });

  it('distinguishes SPONSORED_EXECUTION_REVERTED (payer pays) vs SPONSOR_DECLINED_AT_EXECUTION (sender pays)', async () => {
    const config = await loadConfig();
    const sender = ethers.getAddress('0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8');
    const payer = ethers.getAddress(config.contracts.challengeSponsor);
    const txHashRevert = '0x' + 'aa'.repeat(32);
    const txHashDecline = '0x' + 'bb'.repeat(32);

    const makeRpc = (mode: 'approved-revert' | 'declined'): RpcClient => ({
      async call<T = unknown>(method: string): Promise<T> {
        if (method === 'eth_getTransactionByHash') {
          return {
            type: '0x53',
            gas: ethers.toQuantity(150_000n),
            maxFeePerGas: ethers.toQuantity(10_000_000_000n),
            payer,
          } as T;
        }
        if (method === 'eth_getTransactionReceipt') {
          return {
            blockNumber: ethers.toQuantity(34_300_000n),
            transactionIndex: '0x1',
            type: '0x53',
            status: '0x0',
            from: sender,
            to: config.contracts.referenceApp,
            payer,
            gasUsed: ethers.toQuantity(34_233n),
            effectiveGasPrice: ethers.toQuantity(10_000_000_000n),
            logs:
              mode === 'approved-revert'
                ? [
                    {
                      address: payer,
                      topics: [
                        TOPIC_CHALLENGE_QUOTA_RESERVED,
                        ethers.zeroPadValue(sender, 32),
                        ethers.zeroPadValue('0x01', 32),
                      ],
                      data: ethers.AbiCoder.defaultAbiCoder().encode(
                        ['uint256', 'uint256'],
                        [ethers.parseEther('0.0015'), ethers.parseEther('0.0185')]
                      ),
                    },
                  ]
                : [],
          } as T;
        }
        if (method === 'debug_traceTransaction') {
          throw new Error('tracing disabled on public RPC');
        }
        throw new Error(`unexpected ${method}`);
      },
      async checkPendingCap() {
        return { latestNonce: 1n, pendingNonce: 1n, inFlightCount: 0n, cap: 64n, nearCap: false, atCap: false };
      },
      getCallCount: () => 0,
      destroy: () => undefined,
    });

    const baseSnap = (balWei: bigint, remWei: bigint): StateSnapshot => ({
      sender,
      senderBalanceWei: balWei,
      senderBalancePros: ethers.formatEther(balWei),
      latestNonce: 1n,
      pendingNonce: 1n,
      isLikelyActivated: true,
      payer,
      payerKind: 'challenge',
      blockNumber: 34_300_000n,
      faucetAllowance: null,
      targetedTargetAllowed: null,
      challengeQuota: { account: sender, blockTag: 'latest', remainingWei: remWei, remainingPros: ethers.formatEther(remWei), granted: true },
      registryVault: null,
    });

    // Case 1: Approved, target reverted -> sender delta 0, payer bears fee, quota burned
    const revertF = await inspectTransactionForensics(makeRpc('approved-revert'), config, txHashRevert, {
      before: baseSnap(ethers.parseEther('0.02'), ethers.parseEther('0.02')),
      after: baseSnap(ethers.parseEther('0.02'), ethers.parseEther('0.0185')),
    });
    assert.equal(revertF.classification, 'SPONSORED_EXECUTION_REVERTED');
    assert.equal(revertF.sponsorApproved, true);
    assert.equal(revertF.senderDeltaWei, 0n);
    assert.match(revertF.feeBearer || '', /Payer/);
    assert.equal(revertF.sponsorLogs?.length, 1);

    // Case 2: Sponsor declined -> tx included with status 0x0, sender paid gas, quota untouched
    const gasFee = 34_233n * 10_000_000_000n;
    const declineF = await inspectTransactionForensics(makeRpc('declined'), config, txHashDecline, {
      before: baseSnap(ethers.parseEther('0.02'), ethers.parseEther('0.02')),
      after: baseSnap(ethers.parseEther('0.02') - gasFee, ethers.parseEther('0.02')),
    });
    assert.equal(declineF.classification, 'SPONSOR_DECLINED_AT_EXECUTION');
    assert.equal(declineF.sponsorApproved, false);
    assert.equal(declineF.senderDeltaWei, -gasFee);
    assert.match(declineF.feeBearer || '', /Sender/);
  });
});
