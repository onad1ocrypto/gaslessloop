#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  PROJECT_ROOT,
  assertNotControlAccountB,
  listConfiguredAccounts,
  loadAccountWallet,
  loadConfig,
  normalizeSlot,
  redactError,
  resolveSponsorAddress,
  toJson,
  type GaslessLoopConfig,
} from '../core/config.js';
import { createAtlanticRpc, type RpcClient } from '../core/rpc.js';
import { activateOnce } from '../core/activation.js';
import {
  challengeIface,
  faucetIface,
  referenceAppIface,
  TOPIC_CHALLENGE_QUOTA_RESERVED,
  type StateSnapshot,
} from '../core/sponsor.js';
import {
  GaslessSession,
  type FallbackStrategy,
  type OperationRecord,
  type StateTransition,
} from '../core/session.js';
import {
  loadStarterKitBaselineEvidence,
  renderBoundaryMarkdown,
  renderFeeAttributionMarkdown,
  scanDirectoryForSecrets,
  writeEvidenceJson,
  type BoundaryProofRecord,
} from '../core/evidence.js';
import { WILLPAY_SELECTOR } from '../core/tx53.js';

const HELP = `GaslessLoop CLI — Native 0x53 Sponsored-Transaction Session Engine (Pharos Atlantic 688689)

Usage:
  gaslessloop status   [--account warmup|A|B|C] [--payer faucet|challenge|targeted|0x...]
  gaslessloop activate [--account warmup|A|B|C] [--broadcast]
  gaslessloop send     --to <0x...> --data <0x...> [--account warmup|A|B|C] [--payer faucet|challenge|targeted|0x...]
                       [--value 0] [--payer-data 0x] [--gas-limit N] [--broadcast]
  gaslessloop session  [--account warmup|A|C] [--payer faucet|challenge|targeted|0x...] [--ops 2]
                       [--fallback self-paid|queue|abort] [--simulate] [--broadcast] [--ci]
  gaslessloop verify   [--broadcast] [--fresh-control] [--ci]
  gaslessloop report

Safety defaults:
  - Every mutating command is DRY-RUN by default; pass --broadcast to touch Pharos Atlantic.
  - Negative/tamper/revert probes on control Account B are hard-blocked.
  - Private keys are loaded from .env into memory only and never logged or written to disk.
`;

interface ParsedArgs {
  command: string;
  positional: string[];
  flags: Record<string, string | boolean>;
}

function parseArgs(argv: string[]): ParsedArgs {
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};
  const boolFlags = new Set(['broadcast', 'ci', 'help', 'simulate', 'fresh-control', 'force']);

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg.startsWith('--')) {
      positional.push(arg);
      continue;
    }
    const key = arg.slice(2);
    if (boolFlags.has(key)) {
      flags[key] = true;
      continue;
    }
    if (i + 1 >= argv.length || argv[i + 1].startsWith('--')) {
      throw new Error(`Flag --${key} requires a value.`);
    }
    flags[key] = argv[++i];
  }

  return {
    command: positional[0] || 'help',
    positional: positional.slice(1),
    flags,
  };
}

function printTransition(t: StateTransition): void {
  const quotaStr = t.quotaRemainingWei !== null ? `${ethers.formatEther(t.quotaRemainingWei)} PROS` : 'n/a';
  console.log(`  [STATE] ${t.from} -> ${t.to}  (quota: ${quotaStr}) — ${t.reason}`);
}

/**
 * Deterministic in-memory mock RPC for `gaslessloop session --simulate` (0 RPC calls, 0 gas spent).
 * Models real Pharos Atlantic 0x53 quota reservation, depletion, fallback, and recovery semantics.
 */
export function createSimulatedRpc(config: GaslessLoopConfig, senderAddress: string, payerAddress: string): {
  rpc: RpcClient;
  setQuotaWei: (wei: bigint) => void;
  getQuotaWei: () => bigint;
  setActivated: (v: boolean) => void;
} {
  let activated = false;
  let nonce = 0n;
  let senderBalanceWei = ethers.parseEther('0.02');
  let quotaWei = ethers.parseEther('0.0022'); // ~2 ops before DEGRADED -> EXHAUSTED
  let blockNumber = 34_500_000n;
  const gasPriceWei = 10_000_000_000n; // 10 gwei
  const receipts = new Map<string, Record<string, unknown>>();
  const txs = new Map<string, Record<string, unknown>>();

  const rpc: RpcClient = {
    async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
      if (method === 'eth_chainId') return ethers.toQuantity(config.network.chainId) as T;
      if (method === 'eth_blockNumber') return ethers.toQuantity(blockNumber) as T;
      if (method === 'eth_gasPrice') return ethers.toQuantity(gasPriceWei) as T;
      if (method === 'eth_getBlockByNumber') {
        return { number: ethers.toQuantity(blockNumber), baseFeePerGas: ethers.toQuantity(gasPriceWei) } as T;
      }
      if (method === 'eth_getBalance') {
        return ethers.toQuantity(senderBalanceWei) as T;
      }
      if (method === 'eth_getTransactionCount') {
        return ethers.toQuantity(nonce) as T;
      }
      if (method === 'eth_getProof') {
        return {
          isExist: activated,
          nonce: ethers.toQuantity(nonce),
          balance: ethers.toQuantity(senderBalanceWei),
        } as T;
      }
      if (method === 'eth_estimateGas') {
        return ethers.toQuantity(55_000n) as T;
      }
      if (method === 'eth_call') {
        const callObj = (params[0] || {}) as { to?: string; data?: string };
        const to = (callObj.to || '').toLowerCase();
        const data = (callObj.data || '0x').toLowerCase();

        // SponsorRegistry
        if (to === config.contracts.sponsorRegistry.toLowerCase()) {
          if (data.startsWith('0x')) {
            const lockedSel = ethers.id('lockedBalanceOf(address)').slice(0, 10);
            const maxGasSel = ethers.id('maxGasPriceOf(address)').slice(0, 10);
            const withdrawSel = ethers.id('withdrawalOf(address)').slice(0, 10);
            if (data.startsWith(lockedSel)) {
              return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [ethers.parseEther('410')]) as T;
            }
            if (data.startsWith(maxGasSel)) {
              return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [20_000_000_000n]) as T;
            }
            if (data.startsWith(withdrawSel)) {
              return ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [0n, 0n]) as T;
            }
          }
        }

        // FaucetSponsor
        if (to === config.contracts.faucetSponsor.toLowerCase()) {
          const allowSel = faucetIface.getFunction('allowanceOf')!.selector;
          const periodSel = faucetIface.getFunction('periodSeconds')!.selector;
          if (data.startsWith(allowSel)) {
            return faucetIface.encodeFunctionResult('allowanceOf', [quotaWei, 20799n]) as T;
          }
          if (data.startsWith(periodSel)) {
            return faucetIface.encodeFunctionResult('periodSeconds', [86400n]) as T;
          }
        }

        // ChallengeSponsor
        if (to === config.contracts.challengeSponsor.toLowerCase()) {
          const remSel = challengeIface.getFunction('remainingBudgetWei')!.selector;
          const grantedSel = challengeIface.getFunction('granted')!.selector;
          const capSel = challengeIface.getFunction('maxGasLimitPerTx')!.selector;
          const checkSel = challengeIface.getFunction('checkPayment')!.selector;
          if (data.startsWith(remSel)) {
            return challengeIface.encodeFunctionResult('remainingBudgetWei', [quotaWei]) as T;
          }
          if (data.startsWith(grantedSel)) {
            return challengeIface.encodeFunctionResult('granted', [true]) as T;
          }
          if (data.startsWith(capSel)) {
            return challengeIface.encodeFunctionResult('maxGasLimitPerTx', [300_000n]) as T;
          }
          if (data.startsWith(checkSel)) {
            const [ctx] = challengeIface.decodeFunctionData('checkPayment', data);
            const reserve = BigInt(ctx.gasLimit) * BigInt(ctx.maxFeePerGas);
            const ok = quotaWei >= reserve;
            return challengeIface.encodeFunctionResult('checkPayment', [ok ? 0 : 9, reserve, quotaWei]) as T;
          }
        }

        // Generic willPay(PaymentContext)
        if (data.startsWith(WILLPAY_SELECTOR)) {
          const reserve = 66_000n * gasPriceWei;
          const ok = activated && quotaWei >= reserve;
          return (ok ? '0x' + '0'.repeat(63) + '1' : '0x' + '0'.repeat(64)) as T;
        }

        return ('0x' + '0'.repeat(64)) as T;
      }

      if (method === 'eth_sendRawTransaction') {
        const raw = String(params[0]);
        const hash = ethers.keccak256(raw);
        blockNumber += 1n;
        const gasLimit = 66_000n;
        const reserve = gasLimit * gasPriceWei;
        const gasUsed = 54_200n;
        const approved = quotaWei >= reserve;
        if (approved) {
          quotaWei -= reserve;
        } else {
          senderBalanceWei -= gasUsed * gasPriceWei;
        }
        nonce += 1n;

        txs.set(hash, {
          hash,
          type: '0x53',
          gas: ethers.toQuantity(gasLimit),
          maxFeePerGas: ethers.toQuantity(gasPriceWei),
          payer: payerAddress,
        });
        receipts.set(hash, {
          transactionHash: hash,
          blockNumber: ethers.toQuantity(blockNumber),
          transactionIndex: '0x0',
          type: '0x53',
          status: approved ? '0x1' : '0x0',
          from: senderAddress,
          to: config.contracts.referenceApp,
          payer: payerAddress,
          gasUsed: ethers.toQuantity(gasUsed),
          effectiveGasPrice: ethers.toQuantity(gasPriceWei),
          logs: approved
            ? [
                {
                  address: payerAddress,
                  topics: [
                    TOPIC_CHALLENGE_QUOTA_RESERVED,
                    ethers.zeroPadValue(senderAddress, 32),
                    ethers.toBeHex(nonce - 1n, 32),
                  ],
                  data: ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [reserve, quotaWei]),
                },
              ]
            : [],
        });
        return hash as T;
      }

      if (method === 'eth_getTransactionByHash') {
        return (txs.get(String(params[0])) ?? null) as T;
      }
      if (method === 'eth_getTransactionReceipt') {
        return (receipts.get(String(params[0])) ?? null) as T;
      }

      throw new Error(`Simulated RPC: unsupported method ${method}`);
    },
    async checkPendingCap() {
      return {
        latestNonce: nonce,
        pendingNonce: nonce,
        inFlightCount: 0n,
        cap: 64n,
        nearCap: false,
        atCap: false,
      };
    },
    getCallCount: () => 0,
    destroy: () => undefined,
  };

  return {
    rpc,
    setQuotaWei: (w: bigint) => {
      quotaWei = w;
    },
    getQuotaWei: () => quotaWei,
    setActivated: (v: boolean) => {
      activated = v;
      if (v && nonce === 0n) nonce = 1n;
    },
  };
}

async function cmdStatus(config: GaslessLoopConfig, flags: Record<string, string | boolean>): Promise<void> {
  const rpc = createAtlanticRpc(config);
  try {
    const accounts = flags.account
      ? [
          {
            slot: normalizeSlot(String(flags.account)),
            address: loadAccountWallet(String(flags.account)).wallet.address,
          },
        ]
      : listConfiguredAccounts();

    if (accounts.length === 0) {
      console.log(
        toJson({
          network: config.network.name,
          chainId: config.network.chainId,
          configuredAccounts: [],
          note: 'No private keys configured in .env yet. Copy .env.example to .env to inspect your wallets.',
        })
      );
      return;
    }

    const results: unknown[] = [];
    for (const acc of accounts) {
      const { wallet } = loadAccountWallet(acc.slot);
      const payer = flags.payer
        ? resolveSponsorAddress(config, String(flags.payer))
        : acc.slot === 'WARMUP'
          ? config.contracts.faucetSponsor
          : config.contracts.challengeSponsor;
      const session = new GaslessSession({
        rpc,
        config,
        wallet,
        accountSlot: acc.slot,
        payer,
      });
      const snap = await session.sync();
      results.push({
        slot: acc.slot,
        address: snap.sender,
        sessionState: snap.state,
        activated: snap.activation?.activated ?? false,
        latestNonce: snap.activation?.latestNonce ?? null,
        balancePros: snap.senderBalancePros,
        payer: snap.payer,
        payerKind: snap.payerKind,
        quotaRemainingPros: snap.quotaRemainingPros,
        quotaPercent: snap.quotaPercent,
        latestBlock: snap.latestBlock,
      });
    }

    console.log(
      toJson({
        command: 'status',
        network: config.network.name,
        chainId: config.network.chainId,
        rpcCalls: rpc.getCallCount(),
        accounts: results,
      })
    );
  } finally {
    rpc.destroy();
  }
}

async function cmdActivate(config: GaslessLoopConfig, flags: Record<string, string | boolean>): Promise<void> {
  const slot = normalizeSlot(String(flags.account || 'warmup'));
  const { wallet } = loadAccountWallet(slot);
  const rpc = createAtlanticRpc(config);
  try {
    const res = await activateOnce(rpc, config, wallet, { broadcast: Boolean(flags.broadcast) });
    console.log(toJson({ command: 'activate', slot, ...res }));
  } finally {
    rpc.destroy();
  }
}

async function cmdSend(config: GaslessLoopConfig, flags: Record<string, string | boolean>): Promise<void> {
  const slot = normalizeSlot(String(flags.account || 'warmup'));
  const payer = resolveSponsorAddress(config, String(flags.payer || (slot === 'WARMUP' ? 'faucet' : 'challenge')));
  const to = ethers.getAddress(String(flags.to || config.contracts.referenceApp));
  const data = String(flags.data || referenceAppIface.encodeFunctionData('run', [1n]));
  const value = flags.value ? BigInt(String(flags.value)) : 0n;
  const payerData = String(flags['payer-data'] || '0x');
  const explicitGasLimit = flags['gas-limit'] ? BigInt(String(flags['gas-limit'])) : null;

  if (slot === 'B' && (value > 0n || payerData !== '0x' || data.toLowerCase() === referenceAppIface.encodeFunctionData('run', [0n]).toLowerCase())) {
    assertNotControlAccountB('B', 'send negative/tamper/revert tx');
  }

  const { wallet } = loadAccountWallet(slot);
  const rpc = createAtlanticRpc(config);
  try {
    const session = new GaslessSession({ rpc, config, wallet, accountSlot: slot, payer });
    session.on('stateChanged', printTransition);
    await session.sync(to);
    const rec = await session.execute(
      {
        label: `cli-send-${slot.toLowerCase()}`,
        to,
        data,
        value,
        payerData,
        explicitGasLimit,
      },
      { broadcast: Boolean(flags.broadcast), forceSendOnPreflightDecline: Boolean(flags.force) }
    );
    console.log(toJson({ command: 'send', slot, record: rec }));
  } finally {
    rpc.destroy();
  }
}

async function cmdSession(config: GaslessLoopConfig, flags: Record<string, string | boolean>): Promise<void> {
  const simulate = Boolean(flags.simulate);
  const broadcast = !simulate && Boolean(flags.broadcast);
  const fallbackStrategy = (String(flags.fallback || 'queue') as FallbackStrategy);
  if (!['self-paid', 'queue', 'abort'].includes(fallbackStrategy)) {
    throw new Error(`Invalid --fallback "${fallbackStrategy}". Expected self-paid, queue, or abort.`);
  }
  const opsCount = Math.max(1, Number(flags.ops || 2));

  if (simulate) {
    // Pure offline demo using a deterministic throwaway key (never touches chain or user .env)
    const demoWallet = new ethers.Wallet('0x' + '11'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, demoWallet.address, payer);
    const session = new GaslessSession({
      rpc: sim.rpc,
      config,
      wallet: demoWallet,
      payer,
      fallbackStrategy,
      referenceMaxQuotaWei: ethers.parseEther('0.0022'),
    });
    session.on('stateChanged', printTransition);

    console.log('=== GaslessLoop Session Demo (OFFLINE SIMULATION — 0 RPC / 0 GAS) ===');
    console.log(`Sender: ${demoWallet.address} | Payer: ${payer} | Fallback: ${fallbackStrategy}\n`);

    await session.sync();
    console.log('Step 1: Simulating one-time activation (nonce 0 -> 1)...');
    sim.setActivated(true);
    await session.sync();

    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    for (let i = 1; i <= opsCount + 2; i++) {
      console.log(`\nStep ${i + 1}: Executing gasless op #${i} (ReferenceApp.run(1))...`);
      const rec = await session.execute(
        { label: `sim-op-${i}`, to: config.contracts.referenceApp, data: runSuccess },
        { broadcast: true }
      );
      console.log(`  -> mode=${rec.mode} status=${rec.status} whoPaid=${rec.whoPaid} tx=${rec.txHash ?? 'none'}`);
    }

    console.log('\nFinal Step: Simulating sponsor quota top-up / new 24h epoch -> Recovery...');
    sim.setQuotaWei(ethers.parseEther('0.005'));
    const recov = await session.recover({ drainQueue: true, broadcast: true });
    console.log(`  -> recovered=${recov.recovered} state=${recov.state} drainedQueuedOps=${recov.drained.length}`);
    console.log('\nSummary:', toJson({
      state: session.getState(),
      transitions: session.getSnapshot().transitions.map((t) => `${t.from} -> ${t.to}`),
      totalOps: session.getSnapshot().history.length,
    }));
    return;
  }

  const slot = normalizeSlot(String(flags.account || 'warmup'));
  assertNotControlAccountB(slot, 'full session exhaustion demo');
  const payer = resolveSponsorAddress(config, String(flags.payer || (slot === 'WARMUP' ? 'faucet' : 'challenge')));
  const { wallet } = loadAccountWallet(slot);
  const rpc = createAtlanticRpc(config);

  try {
    const session = new GaslessSession({
      rpc,
      config,
      wallet,
      accountSlot: slot,
      payer,
      fallbackStrategy,
    });
    session.on('stateChanged', printTransition);

    console.log(`=== GaslessLoop Session (${broadcast ? 'LIVE BROADCAST' : 'DRY-RUN PREVIEW'}) ===`);
    console.log(`Slot: ${slot} (${wallet.address}) | Payer: ${payer} | Fallback: ${fallbackStrategy}\n`);

    await session.ensureActivated({ broadcast });

    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    const records: OperationRecord[] = [];
    for (let i = 1; i <= opsCount; i++) {
      const rec = await session.execute(
        {
          label: `session-op-${i}`,
          to: config.contracts.referenceApp,
          data: runSuccess,
        },
        { broadcast }
      );
      records.push(rec);
    }

    console.log(toJson({
      command: 'session',
      broadcast,
      slot,
      finalState: session.getState(),
      snapshot: session.getSnapshot(),
      recordsCount: records.length,
    }));
  } finally {
    rpc.destroy();
  }
}

async function cmdReport(config: GaslessLoopConfig): Promise<void> {
  const secretScan = await scanDirectoryForSecrets(PROJECT_ROOT);
  const evidenceDir = path.join(PROJECT_ROOT, 'evidence');
  await mkdir(evidenceDir, { recursive: true });

  const baselineTxs = await loadStarterKitBaselineEvidence();
  const boundaries: BoundaryProofRecord[] = [];
  const engineRecords: OperationRecord[] = [];

  for (const fname of ['boundary-a-isolation.json', 'boundary-b-attribution.json', 'boundary-c-exhaustion.json']) {
    const full = path.join(evidenceDir, fname);
    if (!existsSync(full)) continue;
    try {
      const parsed = JSON.parse(await readFile(full, 'utf8')) as {
        proof?: BoundaryProofRecord;
        records?: OperationRecord[];
      };
      if (parsed.proof) boundaries.push(parsed.proof);
      if (Array.isArray(parsed.records)) engineRecords.push(...parsed.records);
    } catch {
      // ignore invalid json
    }
  }

  const feeMd = renderFeeAttributionMarkdown({
    chainId: config.network.chainId,
    explorerUrl: config.network.explorerUrl,
    records: engineRecords,
    baselineTxs,
    secretScan,
  });

  const boundaryMd = renderBoundaryMarkdown({
    chainId: config.network.chainId,
    explorerUrl: config.network.explorerUrl,
    boundaries,
    secretScan,
  });

  const feePath = path.join(evidenceDir, 'FEE_ATTRIBUTION.md');
  const boundaryPath = path.join(evidenceDir, 'BOUNDARY.md');
  await writeFile(feePath, feeMd, 'utf8');
  await writeFile(boundaryPath, boundaryMd, 'utf8');
  await writeEvidenceJson('secret-scan.json', secretScan, evidenceDir);

  console.log(
    toJson({
      command: 'report',
      secretScan,
      generated: [path.relative(PROJECT_ROOT, feePath), path.relative(PROJECT_ROOT, boundaryPath)],
      boundariesIncluded: boundaries.length,
      baselineTransactionsIncluded: baselineTxs.length,
    })
  );

  if (!secretScan.passed) {
    process.exitCode = 1;
  }
}

async function main(): Promise<void> {
  const { command, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === 'help' || command === '--help') {
    console.log(HELP);
    return;
  }

  const config = await loadConfig();

  switch (command) {
    case 'status':
      await cmdStatus(config, flags);
      break;
    case 'activate':
      await cmdActivate(config, flags);
      break;
    case 'send':
      await cmdSend(config, flags);
      break;
    case 'session':
      await cmdSession(config, flags);
      break;
    case 'verify': {
      const verifyArgs = ['scripts/verify/run-all.ts'];
      if (flags.broadcast) verifyArgs.push('--broadcast');
      if (flags['fresh-control']) verifyArgs.push('--fresh-control');
      const res = spawnSync(
        process.platform === 'win32' ? 'npx.cmd' : 'npx',
        ['tsx', ...verifyArgs],
        { cwd: PROJECT_ROOT, stdio: 'inherit', shell: process.platform === 'win32' }
      );
      if (res.status && res.status !== 0) {
        process.exitCode = res.status;
      }
      break;
    }
    case 'report':
      await cmdReport(config);
      break;
    default:
      console.error(`Unknown command "${command}".\n\n${HELP}`);
      process.exitCode = 1;
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirectRun) {
  main().catch((err) => {
    console.error(toJson(redactError(err)));
    process.exitCode = 1;
  });
}
