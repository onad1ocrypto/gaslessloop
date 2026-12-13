import { existsSync } from 'node:fs';
import { mkdir, readdir, readFile, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { PROJECT_ROOT, toJson } from './config.js';
import type { OperationRecord } from './session.js';
import type { TxForensics } from './sponsor.js';

export type EvidenceTier = 'VERIFIED' | 'INFERRED' | 'UNOBSERVABLE';

export interface SecretFinding {
  file: string;
  reason: string;
}

export interface SecretScanResult {
  passed: boolean;
  scannedFiles: number;
  findings: SecretFinding[];
}

export interface BoundaryProofRecord {
  id: string;
  title: string;
  category: 'A-Isolation' | 'B-FeeAttribution' | 'C-SessionExhaustion' | 'Control-B';
  mode: 'dry-run' | 'broadcast';
  passed: boolean;
  expectedProtocolBehavior: string;
  actualDiscrepancy: string;
  evidenceFile: string;
  txHashes: { label: string; hash: string; explorerUrl: string; status: string; feeBearer: string }[];
  checks: Record<string, boolean | string | null>;
}

const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'reports', '.secrets']);
const SKIP_FILES = new Set(['.env', 'package-lock.json']);

/**
 * Scans a workspace directory for leaked private keys:
 * 1. Matches any currently configured PRIVATE_KEY* value from process.env.
 * 2. Matches hardcoded PRIVATE_KEY*=0x<64-hex> assignments in tracked files.
 */
export async function scanDirectoryForSecrets(rootDir = PROJECT_ROOT): Promise<SecretScanResult> {
  const configuredSecrets: string[] = [];
  for (const keyName of [
    'PRIVATE_KEY_WARMUP',
    'PRIVATE_KEY_A',
    'PRIVATE_KEY_B',
    'PRIVATE_KEY_C',
    'PRIVATE_KEY',
    'ORGANIZER_PRIVATE_KEY',
  ]) {
    const val = (process.env[keyName] || '').trim().replace(/^0x/i, '').toLowerCase();
    if (val.length === 64 && /^[0-9a-f]{64}$/.test(val)) {
      configuredSecrets.push(val);
    }
  }

  const findings: SecretFinding[] = [];
  let scannedFiles = 0;

  async function walk(dir: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isDirectory()) {
        if (!SKIP_DIRS.has(ent.name)) {
          await walk(path.join(dir, ent.name));
        }
        continue;
      }
      if (!ent.isFile() || SKIP_FILES.has(ent.name)) continue;
      if (ent.name.startsWith('.env.') && ent.name !== '.env.example') continue;

      const full = path.join(dir, ent.name);
      const st = await stat(full);
      if (st.size > 1_000_000) continue;
      scannedFiles += 1;

      const content = await readFile(full, 'utf8').catch(() => '');
      const lower = content.toLowerCase();

      for (const secret of configuredSecrets) {
        if (lower.includes(secret)) {
          findings.push({
            file: path.relative(rootDir, full),
            reason: 'Matches an active configured .env private key value!',
          });
        }
      }

      if (/(?:PRIVATE_KEY|SECRET_KEY|SIGNER_KEY|WALLET_KEY)[A-Z0-9_]*\s*[:=]\s*["']?(?:0x)?[0-9a-fA-F]{64}["']?/i.test(content)) {
        findings.push({
          file: path.relative(rootDir, full),
          reason: 'Contains hardcoded 32-byte private/secret key assignment!',
        });
      }
    }
  }

  await walk(rootDir);
  return {
    passed: findings.length === 0,
    scannedFiles,
    findings,
  };
}

export async function writeEvidenceJson(filename: string, payload: unknown, baseDir = path.join(PROJECT_ROOT, 'evidence')): Promise<string> {
  await mkdir(baseDir, { recursive: true });
  const target = path.join(baseDir, filename);
  await writeFile(target, `${toJson(payload)}\n`, 'utf8');
  return target;
}

/**
 * Fail-closed JSON evidence loader. Throws a clear error when missing or malformed.
 */
export async function loadEvidenceFileStrict<T = Record<string, unknown>>(filePath: string): Promise<T> {
  if (!existsSync(filePath)) {
    throw new Error(`Evidence file not found (fail-closed): ${filePath}`);
  }
  const raw = await readFile(filePath, 'utf8');
  try {
    const parsed = JSON.parse(raw) as T;
    if (!parsed || typeof parsed !== 'object') {
      throw new Error('Root JSON value must be an object');
    }
    return parsed;
  } catch (err) {
    throw new Error(`Malformed evidence JSON in ${filePath}: ${(err as Error).message}`);
  }
}

/**
 * Classifies per-transaction evidence quality into deterministic tiers:
 * - VERIFIED: receipt confirmed + sender balance delta closed + direct approval/settlement proof
 * - INFERRED: receipt confirmed + decision inferred from absence of approval logs / unchanged quota
 * - UNOBSERVABLE: receipt missing, historical sender balance unavailable, or attribution unresolved
 */
export function classifyEvidenceTier(forensics?: Partial<TxForensics> | null): EvidenceTier {
  if (!forensics || !forensics.found) return 'UNOBSERVABLE';
  if (forensics.classification === 'SPONSORED_FEE_ATTRIBUTION_UNRESOLVED') return 'UNOBSERVABLE';
  if (forensics.senderDeltaWei === null || forensics.senderDeltaWei === undefined) return 'UNOBSERVABLE';

  const inferredSources = new Set([
    'challenge_quota_unchanged_without_approval_log',
    'sender_charged_actual_gas_fee',
    'sender_zero_delta_on_0x53_revert',
  ]);
  if (forensics.sponsorDecisionSource && inferredSources.has(forensics.sponsorDecisionSource)) {
    return 'INFERRED';
  }
  return 'VERIFIED';
}

function shortAddr(addr?: string | null): string {
  if (!addr) return '—';
  return addr.length > 14 ? `${addr.slice(0, 10)}…${addr.slice(-4)}` : addr;
}

function shortHash(hash?: string | null): string {
  if (!hash) return '—';
  return hash.length > 14 ? `${hash.slice(0, 12)}…` : hash;
}

/**
 * Generates `FEE_ATTRIBUTION.md` from collected operation records and/or baseline evidence JSON files.
 * Guarantees no `undefined PROS` artifacts and explicitly attributes every fee by envelope + receipt + sender delta + payer logs.
 */
export function renderFeeAttributionMarkdown(params: {
  chainId: number;
  explorerUrl: string;
  records: OperationRecord[];
  baselineTxs?: {
    step: string;
    type: string;
    status: string;
    sender: string;
    actualGasFeePros: string;
    senderDeltaPros: string;
    feeBearer: string;
    classification: string;
    txHash: string;
  }[];
  secretScan: SecretScanResult;
}): string {
  const lines: string[] = [
    '# GaslessLoop — Fee Attribution Report',
    '',
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Network:** Pharos Atlantic Testnet (Chain ID \`${params.chainId}\`, token \`PROS\`)`,
    `- **Secret Scan:** ${params.secretScan.passed ? `PASSED (${params.secretScan.scannedFiles} files scanned, 0 leaks)` : `FAILED (${params.secretScan.findings.length} findings)`}`,
    '- **Attribution Methodology:** Per-transaction `0x53` envelope + receipt `gasUsed × effectiveGasPrice` + sender balance delta + decoded Payer policy logs (`QuotaReserved` / `FaucetSponsor` / `TargetedSponsor`) + pinned `remainingBudgetWei` reads. Shared Vault balance deltas are **never** used as standalone attribution proof.',
    '',
    '## Protocol Fee Semantics (Expected Behavior)',
    '',
    '| Case | Tx Type | Receipt Status | Sender Balance Delta | Sponsor Quota / Vault | Classification |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
    '| Approved & target succeeds | `0x53` | `0x1` (Success) | `0 PROS` | Reserves `gasLimit × maxFee`, settles `gasUsed × effectiveGasPrice` | `SPONSORED_EXECUTION_SUCCESS` |',
    '| Approved & target **reverts** | `0x53` | `0x0` (Reverted) | `0 PROS` (nonce++) | **Quota still burned**; payer still pays actual gas | `SPONSORED_EXECUTION_REVERTED` |',
    '| Sponsor **declines** at execution | `0x53` | `0x0` (Reverted) | `-actualGasFee` (**sender pays**) | Quota & vault untouched | `SPONSOR_DECLINED_AT_EXECUTION` |',
    '| Direct / fallback self-paid tx | `0x02` | `0x1` / `0x0` | `-actualGasFee` (**sender pays**) | Sponsor untouched | `SELF_PAID_STANDARD_TX` |',
    '',
  ];

  if (params.records.length > 0) {
    lines.push('## GaslessLoop Engine Runs', '');
    lines.push('| Label | Mode | Type | Status | Sender | Upfront Reserve | Actual Fee | Who Paid | Tx |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const r of params.records) {
      const txCell =
        r.txHash && r.explorerUrl
          ? `[${shortHash(r.txHash)}](${r.explorerUrl})`
          : r.txHash
            ? `\`${shortHash(r.txHash)}\``
            : '—';
      lines.push(
        `| \`${r.label}\` | \`${r.mode}\` | \`${r.type}\` | ${r.status} | \`${shortAddr(r.sender)}\` | ${r.upfrontReservePros ? `${r.upfrontReservePros} PROS` : '—'} | ${r.actualGasFeePros ? `${r.actualGasFeePros} PROS` : '—'} | ${r.whoPaid} | ${txCell} |`
      );
    }
    lines.push('');
  }

  if (params.baselineTxs && params.baselineTxs.length > 0) {
    lines.push('## Confirmed On-Chain Transactions (Step 2 Baseline + Verification)', '');
    lines.push('| Step / Boundary | Type | Status | Sender | Actual Fee | Sender Delta | Fee Bearer | Classification | Explorer |');
    lines.push('| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |');
    for (const t of params.baselineTxs) {
      lines.push(
        `| \`${t.step}\` | \`${t.type}\` | ${t.status} | \`${shortAddr(t.sender)}\` | \`${t.actualGasFeePros} PROS\` | \`${t.senderDeltaPros} PROS\` | ${t.feeBearer} | \`${t.classification}\` | [${shortHash(t.txHash)}](${params.explorerUrl}/tx/${t.txHash}) |`
      );
    }
    lines.push('');
  }

  lines.push(
    '## Discrepancy vs Expected Protocol Behavior',
    '',
    '- **Expected protocol behavior confirmed:** Target revert under an approved `0x53` call consumes quota and charges the sponsor while keeping sender balance delta at `0 PROS`; sponsor decline on Atlantic v0.19.0 still includes the tx with status `0x0` and charges the sender without touching sponsor quota.',
    '- **Spec note (documentation discrepancy only):** `PharosNetwork/pharos-proposal` specifies a 6-field EOA `payer_digest` (`[chain_id, sender, nonce, max_prio, max_fee, gas_limit]`, matching the official `chain_id=1337` test vector), whereas `starter-kit/skills/pharos-sponsored-tx/SKILL.md` illustrates a 9-field EOA digest including `(to, value, data)`. GaslessLoop implements the canonical 6-field EIP digest by default and exposes the 9-field helper explicitly for transparency.',
    ''
  );

  return lines.join('\n');
}

/**
 * Generates `BOUNDARY.md` documenting all boundary verification results, control tx B,
 * and exact reproduction commands for reviewers with fresh accounts.
 */
export function renderBoundaryMarkdown(params: {
  chainId: number;
  explorerUrl: string;
  boundaries: BoundaryProofRecord[];
  secretScan: SecretScanResult;
}): string {
  const lines: string[] = [
    '# GaslessLoop — Boundary Verification Report',
    '',
    `- **Generated:** ${new Date().toISOString()}`,
    `- **Network:** Pharos Atlantic Testnet (Chain ID \`${params.chainId}\`)`,
    `- **Secret Scan:** ${params.secretScan.passed ? 'PASSED (0 keys leaked)' : 'FAILED'}`,
    '',
    '## Summary Matrix',
    '',
    '| ID | Boundary | Category | Mode | Verdict | Evidence File |',
    '| :--- | :--- | :--- | :--- | :--- | :--- |',
  ];

  for (const b of params.boundaries) {
    lines.push(
      `| \`${b.id}\` | ${b.title} | \`${b.category}\` | \`${b.mode}\` | ${b.passed ? 'PASS' : 'PREVIEW / PENDING'} | \`${b.evidenceFile}\` |`
    );
  }
  lines.push('');

  for (const b of params.boundaries) {
    lines.push(`## ${b.title} (\`${b.id}\`)`, '');
    lines.push(`- **Category:** \`${b.category}\` · **Mode:** \`${b.mode}\` · **Verdict:** **${b.passed ? 'PASS' : 'PREVIEW / PENDING'}**`);
    lines.push(`- **Expected Protocol Behavior:** ${b.expectedProtocolBehavior}`);
    lines.push(`- **Actual Discrepancy:** ${b.actualDiscrepancy}`);
    lines.push('');
    lines.push('**Checks:**');
    for (const [k, v] of Object.entries(b.checks)) {
      lines.push(`- \`${k}\`: \`${String(v)}\``);
    }
    if (b.txHashes.length > 0) {
      lines.push('', '**Transactions:**');
      for (const tx of b.txHashes) {
        lines.push(
          `- \`${tx.label}\`: [${shortHash(tx.hash)}](${tx.explorerUrl}) — ${tx.status} · Fee bearer: ${tx.feeBearer}`
        );
      }
    }
    lines.push('');
  }

  lines.push(
    '## Reproducibility (Fresh Reviewer Accounts)',
    '',
    '```bash',
    'cd gaslessloop',
    'npm ci',
    'npm test                         # Offline unit tests incl. official chain_id 1337 0x53 vector',
    'cp .env.example .env             # Populate fresh A / B / C / WARMUP keys (never commit)',
    'npm run status                   # Read-only activation & quota check',
    'npm run verify                   # Dry-run boundary preview (0 gas spent)',
    'npm run verify -- --broadcast    # Live boundary verification on Pharos Atlantic (688689)',
    'npm run report                   # Regenerate evidence/FEE_ATTRIBUTION.md & evidence/BOUNDARY.md',
    'npm run scan:secrets             # Verify zero private key leaks',
    '```',
    ''
  );

  return lines.join('\n');
}

/**
 * Helper to load verified Step 2 baseline transactions from sibling starter-kit/evidence/ if present,
 * so `gaslessloop report` can cross-reference baseline receipts without duplicating secrets.
 */
export async function loadStarterKitBaselineEvidence(): Promise<
  {
    step: string;
    type: string;
    status: string;
    sender: string;
    actualGasFeePros: string;
    senderDeltaPros: string;
    feeBearer: string;
    classification: string;
    txHash: string;
  }[]
> {
  const starterEvidenceDir = path.resolve(PROJECT_ROOT, '..', 'starter-kit', 'evidence');
  if (!existsSync(starterEvidenceDir)) return [];

  const out: {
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

  const seen = new Set<string>();
  const addStep = (stepName: string, stepObj: { forensics?: Record<string, unknown> } | undefined): void => {
    const f = stepObj?.forensics;
    if (!f || !f.found || typeof f.txHash !== 'string') return;
    const h = f.txHash.toLowerCase();
    if (seen.has(h)) return;
    seen.add(h);
    out.push({
      step: stepName,
      type: String(f.type ?? '0x53'),
      status: String(f.status ?? 'UNKNOWN'),
      sender: String(f.sender ?? ''),
      actualGasFeePros: String(f.actualGasFeePros ?? '0'),
      senderDeltaPros: f.senderDeltaPros !== null && f.senderDeltaPros !== undefined ? String(f.senderDeltaPros) : 'unavailable',
      feeBearer: String(f.feeBearer ?? 'Unconfirmed'),
      classification: String(f.classification ?? 'UNKNOWN'),
      txHash: f.txHash,
    });
  };

  for (const file of ['challenge-01-isolation.json', 'challenge-02-ledger-forensics.json']) {
    const full = path.join(starterEvidenceDir, file);
    if (!existsSync(full)) continue;
    try {
      const parsed = JSON.parse(await readFile(full, 'utf8')) as Record<string, { forensics?: Record<string, unknown> }>;
      const prefix = file.replace(/\.json$/, '');
      for (const key of ['cSpoofAttempt', 'aTamperAttempt', 'bControlAttempt', 'aRevertStep', 'aDirectWillPayStep', 'bControlStep']) {
        if (parsed[key]) addStep(`${prefix}/${key}`, parsed[key]);
      }
    } catch {
      // skip malformed files
    }
  }

  return out;
}
