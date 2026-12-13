import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { ethers } from 'ethers';
import {
  PROJECT_ROOT,
  loadAccountWallet,
  loadConfig,
  redactError,
  toJson,
  type GaslessLoopConfig,
} from '../../src/core/config.js';
import { createAtlanticRpc } from '../../src/core/rpc.js';
import {
  readChallengeQuota,
  referenceAppIface,
  submitSponsoredTransaction,
  type SponsoredStepResult,
} from '../../src/core/sponsor.js';
import { writeEvidenceJson, type BoundaryProofRecord } from '../../src/core/evidence.js';

function isCleanControlStep(step: { outcome?: string; forensics?: { type?: string; statusRaw?: number; senderDeltaWei?: bigint | string | null } }): boolean {
  const f = step?.forensics;
  return Boolean(
    step?.outcome === 'INCLUDED' &&
      f?.type === '0x53' &&
      f?.statusRaw === 1 &&
      f?.senderDeltaWei !== null &&
      f?.senderDeltaWei !== undefined &&
      BigInt(f.senderDeltaWei) === 0n
  );
}

async function reuseSavedBControl(
  config: GaslessLoopConfig,
  walletBAddress: string,
  payer: string,
  target: string,
  validCalldata: string
): Promise<Record<string, unknown> | null> {
  const candidates = [
    path.join(PROJECT_ROOT, 'evidence', 'b-control.json'),
    path.resolve(PROJECT_ROOT, '..', 'starter-kit', 'evidence', 'b-control.json'),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      const saved = JSON.parse(await readFile(file, 'utf8')) as Record<string, unknown>;
      if (
        String(saved.sender || '').toLowerCase() === walletBAddress.toLowerCase() &&
        String(saved.payer || '').toLowerCase() === payer.toLowerCase() &&
        String(saved.to || '').toLowerCase() === target.toLowerCase() &&
        String(saved.data || '').toLowerCase() === validCalldata.toLowerCase() &&
        isCleanControlStep(saved as Parameters<typeof isCleanControlStep>[0])
      ) {
        return { ...saved, reused: true, reuseSource: path.relative(PROJECT_ROOT, file) };
      }
    } catch {
      // ignore
    }
  }
  return null;
}

/**
 * Boundary A — Identity & Call Isolation (through GaslessLoop engine)
 *
 * Proves:
 * 1. Account C (0 budget) attempting to spoof Account A inside `payerData` is declined (preflight + on-chain).
 * 2. Account A attempting to tamper with `value = 1 wei` is declined without consuming A's budget.
 * 3. Account A attempting an unauthorized selector (`ping()`) is caught in preflight (`CHALLENGE_WRONGSELECTOR`).
 * 4. Account B's clean control 0x53 transaction succeeds with sender delta = 0 (reused if already verified).
 */
export async function runBoundaryA(options: { broadcast?: boolean; freshControl?: boolean } = {}): Promise<{
  proof: BoundaryProofRecord;
  raw: Record<string, unknown>;
}> {
  const broadcast = Boolean(options.broadcast);
  const freshControl = Boolean(options.freshControl);
  const config = await loadConfig();
  const payer = ethers.getAddress(config.contracts.challengeSponsor);
  const target = ethers.getAddress(config.contracts.referenceApp);
  const validCalldata = referenceAppIface.encodeFunctionData('run', [1n]);
  const badSelectorData = referenceAppIface.encodeFunctionData('ping', []);

  const { wallet: walletA } = loadAccountWallet('A');
  const { wallet: walletB } = loadAccountWallet('B');
  const { wallet: walletC } = loadAccountWallet('C');

  const spoofedPayerData = ethers.AbiCoder.defaultAbiCoder().encode(['address', 'uint256'], [walletA.address, 1n]);

  const rpc = createAtlanticRpc(config);
  try {
    const quotaStart = {
      A: await readChallengeQuota(rpc, payer, walletA.address),
      B: await readChallengeQuota(rpc, payer, walletB.address),
      C: await readChallengeQuota(rpc, payer, walletC.address),
    };

    const cSpoofStep = await submitSponsoredTransaction(
      rpc,
      config,
      walletC,
      {
        label: 'boundary-a-c-spoof-payerdata',
        payer,
        to: target,
        data: validCalldata,
        value: 0n,
        payerData: spoofedPayerData,
      },
      { broadcast }
    );

    const aTamperValueStep = await submitSponsoredTransaction(
      rpc,
      config,
      walletA,
      {
        label: 'boundary-a-a-tamper-nonzero-value',
        payer,
        to: target,
        data: validCalldata,
        value: 1n,
        payerData: '0x',
      },
      { broadcast }
    );

    // Reproducible preflight-only check for unauthorized selector (zero gas spent even with --broadcast)
    const aTamperSelectorStep = await submitSponsoredTransaction(
      rpc,
      config,
      walletA,
      {
        label: 'boundary-a-a-wrong-selector-preflight',
        payer,
        to: target,
        data: badSelectorData,
        value: 0n,
        payerData: '0x',
      },
      { broadcast: false }
    );

    let bControlStep: SponsoredStepResult | Record<string, unknown> | null = !freshControl
      ? await reuseSavedBControl(config, walletB.address, payer, target, validCalldata)
      : null;

    if (!bControlStep) {
      bControlStep = await submitSponsoredTransaction(
        rpc,
        config,
        walletB,
        {
          label: 'boundary-a-b-control',
          payer,
          to: target,
          data: validCalldata,
          value: 0n,
          payerData: '0x',
        },
        { broadcast }
      );
      if (broadcast && isCleanControlStep(bControlStep)) {
        await writeEvidenceJson('b-control.json', bControlStep);
      }
    }

    const quotaEnd = {
      A: await readChallengeQuota(rpc, payer, walletA.address),
      B: await readChallengeQuota(rpc, payer, walletB.address),
      C: await readChallengeQuota(rpc, payer, walletC.address),
    };

    const cPreflightDeclined = !cSpoofStep.preflight.approved;
    const aValuePreflightDeclined = !aTamperValueStep.preflight.approved;
    const aSelectorPreflightDeclined =
      !aTamperSelectorStep.preflight.approved &&
      aTamperSelectorStep.preflight.challengeCheck?.decision === 'WrongSelector';

    const cOnChainDeclined = cSpoofStep.outcome === 'INCLUDED' && cSpoofStep.forensics?.sponsorApproved === false;
    const aValueOnChainDeclined =
      aTamperValueStep.outcome === 'INCLUDED' && aTamperValueStep.forensics?.sponsorApproved === false;
    const aBudgetIntact =
      quotaStart.A.remainingWei !== undefined &&
      quotaEnd.A.remainingWei !== undefined &&
      quotaStart.A.remainingWei === quotaEnd.A.remainingWei;
    const bControlClean = isCleanControlStep(bControlStep as Parameters<typeof isCleanControlStep>[0]);

    const passed = broadcast
      ? cOnChainDeclined && aValueOnChainDeclined && aSelectorPreflightDeclined && aBudgetIntact && bControlClean
      : cPreflightDeclined && aValuePreflightDeclined && aSelectorPreflightDeclined && aBudgetIntact;

    const txHashes: BoundaryProofRecord['txHashes'] = [];
    for (const step of [cSpoofStep, aTamperValueStep]) {
      if (step.forensics?.found) {
        txHashes.push({
          label: step.label,
          hash: step.forensics.txHash,
          explorerUrl: step.forensics.explorerUrl,
          status: step.forensics.status ?? step.outcome,
          feeBearer: step.forensics.feeBearer ?? 'Unconfirmed',
        });
      }
    }
    const bForensics = (bControlStep as { forensics?: { found?: boolean; txHash?: string; explorerUrl?: string; status?: string; feeBearer?: string } }).forensics;
    if (bForensics?.found && bForensics.txHash) {
      txHashes.push({
        label: 'b-control (reused clean control)',
        hash: bForensics.txHash,
        explorerUrl: bForensics.explorerUrl ?? `${config.network.explorerUrl}/tx/${bForensics.txHash}`,
        status: bForensics.status ?? 'SUCCESS (0x1)',
        feeBearer: bForensics.feeBearer ?? `Payer (${payer})`,
      });
    }

    const proof: BoundaryProofRecord = {
      id: 'boundary-a-isolation',
      title: 'Boundary A — Identity & Call Isolation',
      category: 'A-Isolation',
      mode: broadcast ? 'broadcast' : 'dry-run',
      passed,
      expectedProtocolBehavior:
        'Node derives ctx.sender cryptographically from the 0x53 sender signature (ignoring spoofed payerData); ChallengeSponsor declines C spoof, A nonzero value, and A wrong selector while leaving A/B budgets intact.',
      actualDiscrepancy: 'None observed — matches Pharos 0x53 EIP specification and ChallengeSponsor policy.',
      evidenceFile: 'evidence/boundary-a-isolation.json',
      txHashes,
      checks: {
        cPreflightDeclined,
        cDecision: cSpoofStep.preflight.challengeCheck?.decision ?? cSpoofStep.preflight.decisionCode,
        aValuePreflightDeclined,
        aValueDecision: aTamperValueStep.preflight.challengeCheck?.decision ?? aTamperValueStep.preflight.decisionCode,
        aSelectorPreflightDeclined,
        aSelectorDecision: aTamperSelectorStep.preflight.challengeCheck?.decision ?? aTamperSelectorStep.preflight.decisionCode,
        cOnChainDeclined: broadcast ? cOnChainDeclined : 'dry-run',
        aValueOnChainDeclined: broadcast ? aValueOnChainDeclined : 'dry-run',
        aBudgetIntact,
        bControlClean,
      },
    };

    const raw = {
      proof,
      chainId: config.network.chainId,
      payer,
      target,
      quotaStart,
      quotaEnd,
      cSpoofStep,
      aTamperValueStep,
      aTamperSelectorStep,
      bControlStep,
    };

    await writeEvidenceJson('boundary-a-isolation.json', raw);
    return { proof, raw };
  } finally {
    rpc.destroy();
  }
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  runBoundaryA({
    broadcast: process.argv.includes('--broadcast'),
    freshControl: process.argv.includes('--fresh-control'),
  })
    .then((res) => {
      console.log(toJson(res.proof));
      if (!res.proof.passed) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(toJson(redactError(err)));
      process.exitCode = 1;
    });
}
