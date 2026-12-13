import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  classifyEvidenceTier,
  loadEvidenceFileStrict,
  renderBoundaryMarkdown,
  renderFeeAttributionMarkdown,
  scanDirectoryForSecrets,
  writeEvidenceJson,
} from '../src/core/evidence.js';
import type { TxForensics } from '../src/core/sponsor.js';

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

  // --- Extended offline coverage (+6 tests) ---

  it('writes and parses complete evidence JSON with hash, block, gasUsed, fee, payer, and verdict', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gaslessloop-ev-'));
    try {
      const sample = {
        txHash: '0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095',
        blockNumber: 34_303_750n,
        gasUsed: 34_266n,
        actualGasFeePros: '0.000034266',
        payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
        verdict: { allPassed: true },
      };
      const file = await writeEvidenceJson('sample.json', sample, tmpDir);
      const loaded = await loadEvidenceFileStrict<Record<string, unknown>>(file);
      assert.equal(loaded.txHash, sample.txHash);
      assert.equal(loaded.blockNumber, '34303750');
      assert.equal(loaded.gasUsed, '34266');
      assert.equal(loaded.actualGasFeePros, '0.000034266');
      assert.equal(loaded.payer, sample.payer);
      assert.deepEqual(loaded.verdict, { allPassed: true });
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('classifies evidence tiers accurately: VERIFIED, INFERRED, and UNOBSERVABLE', () => {
    const verified: Partial<TxForensics> = {
      found: true,
      senderDeltaWei: 0n,
      sponsorDecisionSource: 'successful_0x53_receipt',
      classification: 'SPONSORED_EXECUTION_SUCCESS',
    };
    const inferred: Partial<TxForensics> = {
      found: true,
      senderDeltaWei: -29_120_000_000_000n,
      sponsorDecisionSource: 'challenge_quota_unchanged_without_approval_log',
      classification: 'SPONSOR_DECLINED_AT_EXECUTION',
    };
    const unobservableMissing: Partial<TxForensics> = {
      found: false,
    };
    const unobservableNoDelta: Partial<TxForensics> = {
      found: true,
      senderDeltaWei: null,
      classification: 'SPONSORED_FEE_ATTRIBUTION_UNRESOLVED',
    };

    assert.equal(classifyEvidenceTier(verified), 'VERIFIED');
    assert.equal(classifyEvidenceTier(inferred), 'INFERRED');
    assert.equal(classifyEvidenceTier(unobservableMissing), 'UNOBSERVABLE');
    assert.equal(classifyEvidenceTier(unobservableNoDelta), 'UNOBSERVABLE');
  });

  it('formats Pharos Atlantic explorer URLs as https://atlantic.pharosscan.xyz/tx/<hash>', () => {
    const hash = '0x14b72e725b948199ba9d47990bfb0c76ef55fd79eea52d468b3cac82a8e26c9c';
    const md = renderFeeAttributionMarkdown({
      chainId: 688689,
      explorerUrl: 'https://atlantic.pharosscan.xyz',
      records: [],
      baselineTxs: [
        {
          step: 'boundary-b/aRevert',
          type: '0x53',
          status: 'REVERTED (0x0)',
          sender: '0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8',
          actualGasFeePros: '0.000034233',
          senderDeltaPros: '0.0',
          feeBearer: 'Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry',
          classification: 'SPONSORED_EXECUTION_REVERTED',
          txHash: hash,
        },
      ],
      secretScan: { passed: true, scannedFiles: 1, findings: [] },
    });
    assert.ok(md.includes(`https://atlantic.pharosscan.xyz/tx/${hash}`));
  });

  it('fails closed with a clear error when an evidence file is missing or contains corrupted JSON', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gaslessloop-corrupt-'));
    try {
      await assert.rejects(
        () => loadEvidenceFileStrict(path.join(tmpDir, 'does-not-exist.json')),
        /Evidence file not found/
      );

      const badFile = path.join(tmpDir, 'broken.json');
      await writeFile(badFile, '{ invalid json :::', 'utf8');
      await assert.rejects(() => loadEvidenceFileStrict(badFile), /Malformed evidence JSON/);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('flags non-tx-hash 0x + 64-hex secret key assignments while ignoring legitimate tx hashes', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'gaslessloop-sec2-'));
    try {
      // Legitimate tx hash in evidence JSON must pass
      await writeFile(
        path.join(tmpDir, 'evidence.json'),
        JSON.stringify({ txHash: '0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095' }),
        'utf8'
      );
      const okRes = await scanDirectoryForSecrets(tmpDir);
      assert.equal(okRes.passed, true);

      // Leaked SIGNER_KEY / SECRET_KEY 0x + 64-hex must be flagged
      await writeFile(
        path.join(tmpDir, 'config-leak.ts'),
        `const SIGNER_KEY = "0x${'cd'.repeat(32)}";\n`,
        'utf8'
      );
      const leakRes = await scanDirectoryForSecrets(tmpDir);
      assert.equal(leakRes.passed, false);
      assert.equal(leakRes.findings.length, 1);
    } finally {
      await rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('renders Markdown without undefined or NaN for edge inputs (0 quota, empty records, huge block)', () => {
    const scan = { passed: true, scannedFiles: 0, findings: [] };
    const feeMd = renderFeeAttributionMarkdown({
      chainId: 688689,
      explorerUrl: 'https://atlantic.pharosscan.xyz',
      records: [
        {
          id: 'op-edge',
          timestamp: '2026-12-13T00:00:00.000Z',
          label: 'zero-quota-edge',
          mode: 'fallback-aborted',
          broadcast: false,
          stateAfter: 'FALLBACK_ABORTED',
          sender: '0x35824E159FA56847C75C6C8d7B986Af557e2ACb8',
          to: '0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983',
          payer: '0xfa219F1493D5ee63cEbC266327E40F0A299D431B',
          txHash: null,
          explorerUrl: null,
          status: 'FALLBACK_ABORTED',
          type: '0x53',
          gasUsed: null,
          effectiveGasPriceGwei: null,
          upfrontReservePros: '0',
          actualGasFeePros: null,
          whoPaid: 'None (aborted safely)',
          quotaBeforeWei: 0n,
          quotaAfterWei: 0n,
          note: 'Edge case at block 999999999999',
        },
      ],
      baselineTxs: [],
      secretScan: scan,
    });
    assert.ok(!feeMd.includes('undefined'));
    assert.ok(!feeMd.includes('NaN'));
    assert.ok(feeMd.includes('zero-quota-edge'));
  });
});
