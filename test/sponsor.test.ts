import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { loadConfig } from '../src/core/config.js';
import {
  TOPIC_CHALLENGE_QUOTA_RESERVED,
  challengeIface,
  faucetIface,
  inspectTransactionForensics,
  preflightSponsor,
  referenceAppIface,
  sizeSponsoredGas,
  targetedIface,
  type StateSnapshot,
} from '../src/core/sponsor.js';
import { MAX_UINT64, WILLPAY_SELECTOR } from '../src/core/tx53.js';
import type { RpcClient } from '../src/core/rpc.js';

function makePreflightRpc(opts: {
  chainId?: number;
  activated?: boolean;
  challengeDecisionIdx?: number;
  challengeRemainingWei?: bigint;
  faucetRemainingWei?: bigint;
  targetedAllowed?: boolean;
  willPayTrue?: boolean;
  maxGasLimitCap?: bigint;
}): RpcClient {
  const balance = opts.activated === false ? 0n : ethers.parseEther('0.02');
  const nonce = opts.activated === false ? 0n : 2n;
  const gasPrice = 10_000_000_000n;
  const remWei = opts.challengeRemainingWei ?? ethers.parseEther('0.0185');
  const faucetRem = opts.faucetRemainingWei ?? ethers.parseEther('0.01');
  const decisionIdx = opts.challengeDecisionIdx ?? 0;

  return {
    async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
      if (method === 'eth_chainId') return ethers.toQuantity(opts.chainId ?? 688689) as T;
      if (method === 'eth_blockNumber') return ethers.toQuantity(34_555_000n) as T;
      if (method === 'eth_getBlockByNumber') return { baseFeePerGas: ethers.toQuantity(gasPrice) } as T;
      if (method === 'eth_gasPrice') return ethers.toQuantity(gasPrice) as T;
      if (method === 'eth_getBalance') return ethers.toQuantity(balance) as T;
      if (method === 'eth_getTransactionCount') return ethers.toQuantity(nonce) as T;
      if (method === 'eth_estimateGas') return ethers.toQuantity(55_000n) as T;
      if (method === 'eth_call') {
        const callObj = (params[0] || {}) as { to?: string; data?: string };
        const data = (callObj.data || '0x').toLowerCase();

        if (data.startsWith(ethers.id('lockedBalanceOf(address)').slice(0, 10))) {
          return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [ethers.parseEther('410')]) as T;
        }
        if (data.startsWith(ethers.id('maxGasPriceOf(address)').slice(0, 10))) {
          return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [20_000_000_000n]) as T;
        }
        if (data.startsWith(ethers.id('withdrawalOf(address)').slice(0, 10))) {
          return ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [0n, 0n]) as T;
        }
        if (data.startsWith(challengeIface.getFunction('remainingBudgetWei')!.selector)) {
          return challengeIface.encodeFunctionResult('remainingBudgetWei', [remWei]) as T;
        }
        if (data.startsWith(challengeIface.getFunction('granted')!.selector)) {
          return challengeIface.encodeFunctionResult('granted', [remWei > 0n]) as T;
        }
        if (data.startsWith(challengeIface.getFunction('maxGasLimitPerTx')!.selector)) {
          return challengeIface.encodeFunctionResult('maxGasLimitPerTx', [opts.maxGasLimitCap ?? 300_000n]) as T;
        }
        if (data.startsWith(challengeIface.getFunction('checkPayment')!.selector)) {
          return challengeIface.encodeFunctionResult('checkPayment', [decisionIdx, 660_000_000_000_000n, remWei]) as T;
        }
        if (data.startsWith(faucetIface.getFunction('allowanceOf')!.selector)) {
          return faucetIface.encodeFunctionResult('allowanceOf', [faucetRem, 20799n]) as T;
        }
        if (data.startsWith(faucetIface.getFunction('periodSeconds')!.selector)) {
          return faucetIface.encodeFunctionResult('periodSeconds', [86400n]) as T;
        }
        if (data.startsWith(targetedIface.getFunction('sponsoredTarget')!.selector)) {
          const retAddr = opts.targetedAllowed ? '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983' : ethers.ZeroAddress;
          return targetedIface.encodeFunctionResult('sponsoredTarget', [retAddr]) as T;
        }
        if (data.startsWith(WILLPAY_SELECTOR)) {
          const ok = opts.willPayTrue ?? (decisionIdx === 0);
          return (ok ? '0x' + '0'.repeat(63) + '1' : '0x' + '0'.repeat(64)) as T;
        }
        return ('0x' + '0'.repeat(64)) as T;
      }
      throw new Error(`unexpected ${method}`);
    },
    async checkPendingCap() {
      return { latestNonce: nonce, pendingNonce: nonce, inFlightCount: 0n, cap: 64n, nearCap: false, atCap: false };
    },
    getCallCount: () => 0,
    destroy: () => undefined,
  };
}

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

  // --- Extended offline coverage (+7 tests) ---

  it('preflight rejects unallowlisted target on TargetedSponsor with TARGET_NOT_ALLOWLISTED', async () => {
    const config = await loadConfig();
    const rpc = makePreflightRpc({ targetedAllowed: false, willPayTrue: false });
    const res = await preflightSponsor(rpc, config, {
      sender: '0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8',
      payer: config.contracts.targetedSponsor,
      to: config.contracts.referenceApp,
      data: referenceAppIface.encodeFunctionData('run', [1n]),
    });
    assert.equal(res.approved, false);
    assert.equal(res.decisionCode, 'TARGET_NOT_ALLOWLISTED');
  });

  it('preflight rejects wrong selector on ChallengeSponsor with CHALLENGE_WRONGSELECTOR', async () => {
    const config = await loadConfig();
    // Decision index 7 = WrongSelector
    const rpc = makePreflightRpc({ challengeDecisionIdx: 7, willPayTrue: false });
    const res = await preflightSponsor(rpc, config, {
      sender: '0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8',
      payer: config.contracts.challengeSponsor,
      to: config.contracts.referenceApp,
      data: referenceAppIface.encodeFunctionData('ping', []),
    });
    assert.equal(res.approved, false);
    assert.equal(res.decisionCode, 'CHALLENGE_WRONGSELECTOR');
  });

  it('preflight rejects gasLimit > cap on ChallengeSponsor with CHALLENGE_GASLIMITTOOHIGH', async () => {
    const config = await loadConfig();
    // Decision index 8 = GasLimitTooHigh
    const rpc = makePreflightRpc({ challengeDecisionIdx: 8, willPayTrue: false });
    const res = await preflightSponsor(rpc, config, {
      sender: '0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8',
      payer: config.contracts.challengeSponsor,
      to: config.contracts.referenceApp,
      explicitGasLimit: 500_000n,
    });
    assert.equal(res.approved, false);
    assert.equal(res.decisionCode, 'CHALLENGE_GASLIMITTOOHIGH');
  });

  it('preflight rejects non-zero value on ChallengeSponsor with CHALLENGE_NONZEROVALUE', async () => {
    const config = await loadConfig();
    // Decision index 6 = NonZeroValue
    const rpc = makePreflightRpc({ challengeDecisionIdx: 6, willPayTrue: false });
    const res = await preflightSponsor(rpc, config, {
      sender: '0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8',
      payer: config.contracts.challengeSponsor,
      to: config.contracts.referenceApp,
      value: 1n,
    });
    assert.equal(res.approved, false);
    assert.equal(res.decisionCode, 'CHALLENGE_NONZEROVALUE');
  });

  it('preflight rejects insufficient quota (QUOTA_EXHAUSTED) and unactivated sender (SENDER_NOT_ACTIVATED)', async () => {
    const config = await loadConfig();
    // Decision index 9 = InsufficientBudget
    const rpcQuota = makePreflightRpc({ challengeDecisionIdx: 9, challengeRemainingWei: 0n, willPayTrue: false });
    const resQuota = await preflightSponsor(rpcQuota, config, {
      sender: '0x35824E159FA56847C75C6C8d7B986Af557e2ACb8',
      payer: config.contracts.challengeSponsor,
      to: config.contracts.referenceApp,
    });
    assert.equal(resQuota.approved, false);
    assert.equal(resQuota.decisionCode, 'QUOTA_EXHAUSTED');

    const rpcUnact = makePreflightRpc({ activated: false, willPayTrue: false });
    const resUnact = await preflightSponsor(rpcUnact, config, {
      sender: '0x19e7e376e7c213b7e7e7e46cc70a5dd086daff2a',
      payer: config.contracts.challengeSponsor,
      to: config.contracts.referenceApp,
    });
    assert.equal(resUnact.approved, false);
    assert.equal(resUnact.decisionCode, 'SENDER_NOT_ACTIVATED');
  });

  it('attributes approved successful 0x53 transaction to Payer with senderDelta = 0', async () => {
    const config = await loadConfig();
    const sender = ethers.getAddress('0xFFB82378095CDB7115AEd609e8a1B8cBa42Ef1D0');
    const payer = ethers.getAddress(config.contracts.challengeSponsor);
    const txHash = '0x' + 'cc'.repeat(32);

    const rpc: RpcClient = {
      async call<T = unknown>(method: string): Promise<T> {
        if (method === 'eth_getTransactionByHash') {
          return { type: '0x53', gas: ethers.toQuantity(53_477n), maxFeePerGas: ethers.toQuantity(10_000_000_000n), payer } as T;
        }
        if (method === 'eth_getTransactionReceipt') {
          return {
            blockNumber: ethers.toQuantity(34_300_100n),
            transactionIndex: '0x0',
            type: '0x53',
            status: '0x1',
            from: sender,
            to: config.contracts.referenceApp,
            payer,
            gasUsed: ethers.toQuantity(34_266n),
            effectiveGasPrice: ethers.toQuantity(1_000_000_000n),
            logs: [
              {
                address: payer,
                topics: [TOPIC_CHALLENGE_QUOTA_RESERVED, ethers.zeroPadValue(sender, 32), ethers.toBeHex(1n, 32)],
                data: ethers.AbiCoder.defaultAbiCoder().encode(
                  ['uint256', 'uint256'],
                  [534_770_000_000_000n, 9_465_230_000_000_000n]
                ),
              },
            ],
          } as T;
        }
        throw new Error(`unexpected ${method}`);
      },
      async checkPendingCap() {
        return { latestNonce: 2n, pendingNonce: 2n, inFlightCount: 0n, cap: 64n, nearCap: false, atCap: false };
      },
      getCallCount: () => 0,
      destroy: () => undefined,
    };

    const snap = (bal: bigint, rem: bigint): StateSnapshot => ({
      sender,
      senderBalanceWei: bal,
      senderBalancePros: ethers.formatEther(bal),
      latestNonce: 2n,
      pendingNonce: 2n,
      isLikelyActivated: true,
      payer,
      payerKind: 'challenge',
      blockNumber: 34_300_100n,
      faucetAllowance: null,
      targetedTargetAllowed: null,
      challengeQuota: { account: sender, blockTag: 'latest', remainingWei: rem, remainingPros: ethers.formatEther(rem), granted: true },
      registryVault: null,
    });

    const f = await inspectTransactionForensics(rpc, config, txHash, {
      before: snap(ethers.parseEther('0.019979'), ethers.parseEther('0.01')),
      after: snap(ethers.parseEther('0.019979'), ethers.parseEther('0.00946523')),
    });
    assert.equal(f.classification, 'SPONSORED_EXECUTION_SUCCESS');
    assert.equal(f.sponsorApproved, true);
    assert.equal(f.senderDeltaWei, 0n);
    assert.equal(f.actualGasFeePros, '0.000034266');
    assert.match(f.feeBearer || '', /Payer/);
  });

  it('rejects extreme explicitGasLimit values (0 and > uint64) in sizeSponsoredGas', async () => {
    const config = await loadConfig();
    const rpc = makePreflightRpc({});

    await assert.rejects(
      () =>
        sizeSponsoredGas(
          rpc,
          config,
          { from: '0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8', to: config.contracts.referenceApp, payer: config.contracts.challengeSponsor },
          0n
        ),
      /Invalid explicitGasLimit/
    );

    await assert.rejects(
      () =>
        sizeSponsoredGas(
          rpc,
          config,
          { from: '0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8', to: config.contracts.referenceApp, payer: config.contracts.challengeSponsor },
          MAX_UINT64 + 1n
        ),
      /Invalid explicitGasLimit/
    );
  });
});
