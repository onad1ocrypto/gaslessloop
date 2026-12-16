import path from 'node:path';
import { writeFile } from 'node:fs/promises';
import { PROJECT_ROOT, listConfiguredAccounts, loadConfig, redactError, toJson } from '../../src/core/config.js';
import {
  loadStarterKitBaselineEvidence,
  renderBoundaryMarkdown,
  renderFeeAttributionMarkdown,
  scanDirectoryForSecrets,
  writeEvidenceJson,
  type BoundaryProofRecord,
} from '../../src/core/evidence.js';
import { runBoundaryA } from './boundary-a-isolation.js';
import { runBoundaryB } from './boundary-b-attribution.js';
import { runBoundaryCExhaustion } from './boundary-c-exhaustion.js';

export async function runAllBoundaries(options: { broadcast?: boolean; freshControl?: boolean } = {}): Promise<{
  allPassed: boolean;
  boundaries: BoundaryProofRecord[];
}> {
  const broadcast = Boolean(options.broadcast);
  const config = await loadConfig();
  const configured = new Set(listConfiguredAccounts().map((a) => a.slot));
  const hasABC = configured.has('A') && configured.has('B') && configured.has('C');

  const boundaries: BoundaryProofRecord[] = [];
  const engineTxs: {
    step: string;
    type: string;
    status: string;
    sender: string;
    actualGasFeePros: string;
    senderDeltaPros: string;
    feeBearer: string;
    classification: string;
    txHash: string;
  }[] = [];

  const collectStepForensics = (stepLabel: string, stepObj: unknown): void => {
    const f = (stepObj as { forensics?: Record<string, unknown> } | undefined)?.forensics;
    if (!f || !f.found || typeof f.txHash !== 'string') return;
    engineTxs.push({
      step: stepLabel,
      type: String(f.type ?? '0x53'),
      status: String(f.status ?? 'UNKNOWN'),
      sender: String(f.sender ?? ''),
      actualGasFeePros: String(f.actualGasFeePros ?? '0'),
      senderDeltaPros:
        f.senderDeltaPros !== null && f.senderDeltaPros !== undefined ? String(f.senderDeltaPros) : 'unavailable',
      feeBearer: String(f.feeBearer ?? 'Unconfirmed'),
      classification: String(f.classification ?? 'UNKNOWN'),
      txHash: f.txHash,
    });
  };

  if (hasABC) {
    const resA = await runBoundaryA({ broadcast, freshControl: Boolean(options.freshControl) });
    boundaries.push(resA.proof);
    collectStepForensics('gaslessloop-boundary-a/cSpoof', resA.raw.cSpoofStep);
    collectStepForensics('gaslessloop-boundary-a/aTamperValue', resA.raw.aTamperValueStep);
    collectStepForensics('gaslessloop-boundary-a/bControl', resA.raw.bControlStep);

    const resB = await runBoundaryB({ broadcast });
    boundaries.push(resB.proof);
    collectStepForensics('gaslessloop-boundary-b/aRevert', resB.raw.aRevertStep);
    collectStepForensics('gaslessloop-boundary-b/aDirectWillPay', resB.raw.directWillPayStep);
  } else {
    console.warn(
      '[verify] PRIVATE_KEY_A/B/C not all configured; skipping live RPC Boundaries A & B and running offline Boundary C only.'
    );
  }

  const resC = await runBoundaryCExhaustion();
  boundaries.push(resC.proof);

  const secretScan = await scanDirectoryForSecrets(PROJECT_ROOT);
  const starterBaselineTxs = await loadStarterKitBaselineEvidence();
  const seenHashes = new Set(engineTxs.map((t) => t.txHash.toLowerCase()));
  const mergedTxs = [
    ...engineTxs,
    ...starterBaselineTxs.filter((t) => !seenHashes.has(t.txHash.toLowerCase())),
  ];

  const evidenceDir = path.join(PROJECT_ROOT, 'evidence');
  if (hasABC) {
    await writeFile(
      path.join(evidenceDir, 'FEE_ATTRIBUTION.md'),
      renderFeeAttributionMarkdown({
        chainId: config.network.chainId,
        explorerUrl: config.network.explorerUrl,
        records: [],
        baselineTxs: mergedTxs,
        secretScan,
      }),
      'utf8'
    );
    await writeFile(
      path.join(evidenceDir, 'BOUNDARY.md'),
      renderBoundaryMarkdown({
        chainId: config.network.chainId,
        explorerUrl: config.network.explorerUrl,
        boundaries,
        secretScan,
      }),
      'utf8'
    );
  } else {
    console.warn(
      '[verify] partial run (no PRIVATE_KEY_A/B/C): committed evidence reports left untouched. Configure keys or run `npm run report` to regenerate.'
    );
  }

  const allPassed = secretScan.passed && boundaries.every((b) => b.passed);
  if (hasABC) {
    await writeEvidenceJson('boundary-run-summary.json', {
      timestamp: new Date().toISOString(),
      broadcast,
      allPassed,
      secretScan,
      boundaries,
    });
  }

  console.log(
    toJson({
      broadcast,
      allPassed,
      secretScanPassed: secretScan.passed,
      boundaries: boundaries.map((b) => ({ id: b.id, mode: b.mode, passed: b.passed })),
    })
  );

  if (!allPassed) {
    process.exitCode = 1;
  }
  return { allPassed, boundaries };
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  runAllBoundaries({
    broadcast: process.argv.includes('--broadcast'),
    freshControl: process.argv.includes('--fresh-control'),
  }).catch((err) => {
    console.error(toJson(redactError(err)));
    process.exitCode = 1;
  });
}
