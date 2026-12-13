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

  if (hasABC) {
    const resA = await runBoundaryA({ broadcast, freshControl: Boolean(options.freshControl) });
    boundaries.push(resA.proof);
    const resB = await runBoundaryB({ broadcast });
    boundaries.push(resB.proof);
  } else {
    console.warn(
      '[verify] PRIVATE_KEY_A/B/C not all configured; skipping live RPC Boundaries A & B and running offline Boundary C only.'
    );
  }

  const resC = await runBoundaryCExhaustion();
  boundaries.push(resC.proof);

  const secretScan = await scanDirectoryForSecrets(PROJECT_ROOT);
  const baselineTxs = await loadStarterKitBaselineEvidence();

  const evidenceDir = path.join(PROJECT_ROOT, 'evidence');
  await writeFile(
    path.join(evidenceDir, 'FEE_ATTRIBUTION.md'),
    renderFeeAttributionMarkdown({
      chainId: config.network.chainId,
      explorerUrl: config.network.explorerUrl,
      records: [],
      baselineTxs,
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

  const allPassed = secretScan.passed && boundaries.every((b) => b.passed);
  await writeEvidenceJson('boundary-run-summary.json', {
    timestamp: new Date().toISOString(),
    broadcast,
    allPassed,
    secretScan,
    boundaries,
  });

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
