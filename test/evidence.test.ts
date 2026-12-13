import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  renderBoundaryMarkdown,
  renderFeeAttributionMarkdown,
  scanDirectoryForSecrets,
} from '../src/core/evidence.js';

describe('core/evidence — report generation & secret scanning', () => {
  it('detects hardcoded PRIVATE_KEY assignments and passes on clean directories', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gaslessloop-scan-'));
    try {
      await writeFile(path.join(tmpDir, 'clean.ts'), 'export const chainId = 688689;\n', 'utf8');
      const cleanRes = await scanDirectoryForSecrets(tmpDir);
      assert.equal(cleanRes.passed, true);
      assert.equal(cleanRes.findings.length, 0);

      await writeFile(
        path.join(tmpDir, 'leak.txt'),
        `PRIVATE_KEY_A=0x${'ab'.repeat(32)}\n`,
        'utf8'
      );
      const leakRes = await scanDirectoryForSecrets(tmpDir);
      assert.equal(leakRes.passed, false);
      assert.equal(leakRes.findings.length, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders clean FEE_ATTRIBUTION.md and BOUNDARY.md with zero undefined values', () => {
    const scan = { passed: true, scannedFiles: 12, findings: [] };
    const feeMd = renderFeeAttributionMarkdown({
      chainId: 688689,
      explorerUrl: 'https://atlantic.pharosscan.xyz',
      records: [],
      baselineTxs: [
        {
          step: 'challenge-01/bControl',
          type: '0x53',
          status: 'SUCCESS (0x1)',
          sender: '0xFFB82378095CDB7115AEd609e8a1B8cBa42Ef1D0',
          actualGasFeePros: '0.000034266',
          senderDeltaPros: '0',
          feeBearer: 'Payer (0xfa21...431B) via SponsorRegistry',
          classification: 'SPONSORED_EXECUTION_SUCCESS',
          txHash: '0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095',
        },
      ],
      secretScan: scan,
    });
    assert.ok(!feeMd.includes('undefined PROS'));
    assert.ok(feeMd.includes('0.000034266 PROS'));
    assert.ok(feeMd.includes('Expected protocol behavior'));

    const boundaryMd = renderBoundaryMarkdown({
      chainId: 688689,
      explorerUrl: 'https://atlantic.pharosscan.xyz',
      boundaries: [
        {
          id: 'boundary-c-exhaustion',
          title: 'Boundary C — Exhaustion',
          category: 'C-SessionExhaustion',
          mode: 'dry-run',
          passed: true,
          expectedProtocolBehavior: 'Preflight catches exhaustion before broadcast.',
          actualDiscrepancy: 'None.',
          evidenceFile: 'evidence/boundary-c-exhaustion.json',
          txHashes: [],
          checks: { recovered: true },
        },
      ],
      secretScan: scan,
    });
    assert.ok(boundaryMd.includes('Boundary C — Exhaustion'));
    assert.ok(boundaryMd.includes('PASS'));
  });
});
