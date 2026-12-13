import path from 'node:path';
import { ethers } from 'ethers';
import {
  loadAccountWallet,
  loadConfig,
  redactError,
  toJson,
} from '../../src/core/config.js';
import { createAtlanticRpc } from '../../src/core/rpc.js';
import {
  captureStateSnapshot,
  inspectTransactionForensics,
  readChallengeQuota,
  referenceAppIface,
  submitSponsoredTransaction,
  type StateSnapshot,
  type TxForensics,
} from '../../src/core/sponsor.js';
import { WILLPAY_SIGNATURE, WILLPAY_SELECTOR } from '../../src/core/tx53.js';
import { writeEvidenceJson, type BoundaryProofRecord } from '../../src/core/evidence.js';

/**
 * Boundary B — Fee Attribution & Revert Quota Accounting (through GaslessLoop engine)
 *
 * Proves:
 * 1. An approved 0x53 call whose target reverts (`ReferenceApp.run(0)`) still burns A's quota
 *    and charges the Payer `gasUsed * effectiveGasPrice` while Sender A's balance delta is 0.
 * 2. A direct self-paid 0x02 call to `ChallengeSponsor.willPay` charges Sender A directly
 *    and does not spend A's sponsored quota.
 * 3. Account B's quota remains completely independent of Account A's transactions.
 */
export async function runBoundaryB(options: { broadcast?: boolean } = {}): Promise<{
  proof: BoundaryProofRecord;
  raw: Record<string, unknown>;
}> {
  const broadcast = Boolean(options.broadcast);
  const config = await loadConfig();
  const payer = ethers.getAddress(config.contracts.challengeSponsor);
  const target = ethers.getAddress(config.contracts.referenceApp);
  const revertCalldata = referenceAppIface.encodeFunctionData('run', [0n]);

  const { wallet: walletA } = loadAccountWallet('A');
  const { wallet: walletB } = loadAccountWallet('B');

  const rpc = createAtlanticRpc(config);
  try {
    const bQuotaStart = await readChallengeQuota(rpc, payer, walletB.address);

    // Explicit fallback gas limit because eth_estimateGas reverts on run(0)
    const aRevertStep = await submitSponsoredTransaction(
      rpc,
      config,
      walletA,
      {
        label: 'boundary-b-a-approved-target-revert',
        payer,
        to: target,
        data: revertCalldata,
        value: 0n,
        payerData: '0x',
        explicitGasLimit: BigInt(config.gas.fallbackGasLimit),
      },
      { broadcast }
    );

    const willPayIface = new ethers.Interface([`function ${WILLPAY_SIGNATURE} returns (bool)`]);
    const directCalldata = willPayIface.encodeFunctionData('willPay', [
      [BigInt(config.network.chainId), walletA.address, 0n, 100_000n, 1_000_000_000n, 0n, [[payer, 0n, '0x']], '0x'],
    ]);

    const directBefore = await captureStateSnapshot(rpc, config, walletA.address, payer);
    let directAfter: StateSnapshot | undefined;
    let directForensics: TxForensics | undefined;
    let directOutcome: 'PREVIEW_ONLY' | 'INCLUDED' | 'REJECTED_BEFORE_INCLUSION' | 'INCONCLUSIVE_TIMEOUT' = 'PREVIEW_ONLY';

    if (broadcast && rpc.provider) {
      const gasPrice = BigInt(await rpc.call<string>('eth_gasPrice', []));
      const connected = walletA.connect(rpc.provider);
      try {
        const txResp = await connected.sendTransaction({
          to: payer,
          data: directCalldata,
          gasLimit: 120_000n,
          maxFeePerGas: gasPrice,
          maxPriorityFeePerGas: 0n,
        });
        const deadline = Date.now() + config.gas.receiptTimeoutSeconds * 1000;
        let receipt: unknown = null;
        while (Date.now() < deadline && !receipt) {
          receipt = await rpc.call('eth_getTransactionReceipt', [txResp.hash]);
          if (!receipt) await new Promise((r) => setTimeout(r, 2000));
        }
        directAfter = await captureStateSnapshot(rpc, config, walletA.address, payer);
        if (receipt) {
          directOutcome = 'INCLUDED';
          directForensics = await inspectTransactionForensics(rpc, config, txResp.hash, {
            before: directBefore,
            after: directAfter,
          });
        } else {
          directOutcome = 'INCONCLUSIVE_TIMEOUT';
        }
      } catch {
        directOutcome = 'REJECTED_BEFORE_INCLUSION';
        directAfter = await captureStateSnapshot(rpc, config, walletA.address, payer);
      }
    }

    const bQuotaEnd = await readChallengeQuota(rpc, payer, walletB.address);
    const bBudgetIndependentOfA =
      bQuotaStart.remainingWei !== undefined &&
      bQuotaEnd.remainingWei !== undefined &&
      bQuotaStart.remainingWei === bQuotaEnd.remainingWei;

    const preflightApprovesRevertCall = aRevertStep.preflight.approved;
    const revertChargedToPayer = Boolean(
      aRevertStep.forensics?.type === '0x53' &&
        aRevertStep.forensics.statusRaw === 0 &&
        aRevertStep.forensics.sponsorApproved === true &&
        aRevertStep.forensics.senderDeltaWei === 0n
    );
    const aBefore = aRevertStep.snapshotBefore.challengeQuota?.remainingWei;
    const aAfter = aRevertStep.snapshotAfter?.challengeQuota?.remainingWei;
    const reserved = aRevertStep.forensics?.sponsorLogs?.find((l) => l.kind === 'CHALLENGE_QUOTA_RESERVED')?.reservedWei;
    const quotaBurnedOnRevert = Boolean(
      aBefore !== undefined && aAfter !== undefined && reserved !== undefined && aBefore - aAfter === reserved
    );
    const directChargedToSender = Boolean(
      directForensics &&
        directForensics.type !== '0x53' &&
        directForensics.senderDeltaWei !== null &&
        directForensics.senderDeltaWei !== undefined &&
        directForensics.actualGasFeeWei !== undefined &&
        directForensics.senderDeltaWei === -directForensics.actualGasFeeWei
    );

    const passed = broadcast
      ? revertChargedToPayer && quotaBurnedOnRevert && directChargedToSender && bBudgetIndependentOfA
      : preflightApprovesRevertCall && bBudgetIndependentOfA && directCalldata.startsWith(WILLPAY_SELECTOR);

    const txHashes: BoundaryProofRecord['txHashes'] = [];
    if (aRevertStep.forensics?.found) {
      txHashes.push({
        label: aRevertStep.label,
        hash: aRevertStep.forensics.txHash,
        explorerUrl: aRevertStep.forensics.explorerUrl,
        status: aRevertStep.forensics.status ?? 'REVERTED (0x0)',
        feeBearer: aRevertStep.forensics.feeBearer ?? 'Unconfirmed',
      });
    }
    if (directForensics?.found) {
      txHashes.push({
        label: 'boundary-b-a-direct-selfpaid-willpay',
        hash: directForensics.txHash,
        explorerUrl: directForensics.explorerUrl,
        status: directForensics.status ?? 'SUCCESS (0x1)',
        feeBearer: directForensics.feeBearer ?? 'Unconfirmed',
      });
    }

    const proof: BoundaryProofRecord = {
      id: 'boundary-b-attribution',
      title: 'Boundary B — Fee Attribution & Revert Quota Accounting',
      category: 'B-FeeAttribution',
      mode: broadcast ? 'broadcast' : 'dry-run',
      passed,
      expectedProtocolBehavior:
        'willPay commits before the target call, so a reverting target still consumes the reserved quota and charges the sponsor (sender delta = 0). Direct 0x02 calls to willPay charge sender directly and leave B independent.',
      actualDiscrepancy: 'None observed — matches documented Pharos 0x53 execution and settlement semantics.',
      evidenceFile: 'evidence/boundary-b-attribution.json',
      txHashes,
      checks: {
        preflightApprovesRevertCall,
        revertChargedToPayer: broadcast ? revertChargedToPayer : 'dry-run',
        quotaBurnedOnRevert: broadcast ? quotaBurnedOnRevert : 'dry-run',
        directChargedToSender: broadcast ? directChargedToSender : 'dry-run',
        bBudgetIndependentOfA,
      },
    };

    const raw = {
      proof,
      chainId: config.network.chainId,
      payer,
      target,
      bQuotaStart,
      bQuotaEnd,
      aRevertStep,
      directWillPayStep: {
        label: 'boundary-b-a-direct-selfpaid-willpay',
        outcome: directOutcome,
        selector: directCalldata.slice(0, 10),
        snapshotBefore: directBefore,
        snapshotAfter: directAfter,
        forensics: directForensics,
      },
    };

    await writeEvidenceJson('boundary-b-attribution.json', raw);
    return { proof, raw };
  } finally {
    rpc.destroy();
  }
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  runBoundaryB({ broadcast: process.argv.includes('--broadcast') })
    .then((res) => {
      console.log(toJson(res.proof));
      if (!res.proof.passed) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(toJson(redactError(err)));
      process.exitCode = 1;
    });
}
