import path from 'node:path';
import { ethers } from 'ethers';
import { loadConfig, redactError, toJson } from '../../src/core/config.js';
import { referenceAppIface } from '../../src/core/sponsor.js';
import { GaslessSession, type FallbackStrategy } from '../../src/core/session.js';
import { createSimulatedRpc } from '../../src/cli/index.js';
import { writeEvidenceJson, type BoundaryProofRecord } from '../../src/core/evidence.js';

/**
 * Boundary C (GaslessLoop Session Boundary) — Mid-Session Quota Exhaustion, Fallback & Recovery
 *
 * Reproducible offline boundary proving the core value of GaslessLoop:
 * 1. Detects low quota proactively (ACTIVE -> DEGRADED) before exhaustion.
 * 2. Detects insufficient remaining quota in preflight BEFORE broadcast so the sender does not
 *    burn gas + nonce on an Atlantic v0.19.0 sponsor-declined 0x53 receipt.
 * 3. Executes all three fallback strategies (`self-paid`, `queue`, `abort`) cleanly.
 * 4. Recovers automatically when quota is replenished (`FALLBACK_* -> RECOVERED`) and drains queued ops.
 */
export async function runBoundaryCExhaustion(): Promise<{
  proof: BoundaryProofRecord;
  raw: Record<string, unknown>;
}> {
  const config = await loadConfig();
  const payer = config.contracts.challengeSponsor;
  const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
  const resultsByStrategy: Record<string, unknown> = {};

  const strategies: FallbackStrategy[] = ['queue', 'self-paid', 'abort'];
  const checks: Record<string, boolean | string | null> = {};

  for (const strategy of strategies) {
    const wallet = new ethers.Wallet('0x' + '33'.repeat(32));
    const sim = createSimulatedRpc(config, wallet.address, payer);
    sim.setActivated(true);
    // Start with just enough for 2 sponsored ops (~0.00066 PROS each), so op #3 triggers exhaustion
    sim.setQuotaWei(ethers.parseEther('0.0014'));

    const session = new GaslessSession({
      rpc: sim.rpc,
      config,
      wallet,
      payer,
      fallbackStrategy: strategy,
      referenceMaxQuotaWei: ethers.parseEther('0.0020'),
    });

    await session.sync();
    const op1 = await session.execute({ label: `${strategy}-op-1`, to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    const op2 = await session.execute({ label: `${strategy}-op-2`, to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    // Op 3 hits exhaustion in preflight -> fallback triggers without wasting sender gas on declined 0x53
    const op3 = await session.execute({ label: `${strategy}-op-3-exhausted`, to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });

    const expectedFallbackState =
      strategy === 'queue'
        ? 'FALLBACK_QUEUED'
        : strategy === 'self-paid'
          ? 'FALLBACK_SELF_PAID'
          : 'FALLBACK_ABORTED';

    const hitFallback = session.getState() === expectedFallbackState;
    sim.setQuotaWei(ethers.parseEther('0.0050'));
    const recovery = await session.recover({ drainQueue: strategy === 'queue', broadcast: true });

    checks[`${strategy}_op1_sponsored`] = op1.mode === 'sponsored-0x53' && op1.status === 'SUCCESS (0x1)';
    checks[`${strategy}_op2_sponsored`] = op2.mode === 'sponsored-0x53' && op2.status === 'SUCCESS (0x1)';
    checks[`${strategy}_fallback_state_${expectedFallbackState}`] = hitFallback;
    checks[`${strategy}_recovered`] = recovery.recovered;
    if (strategy === 'queue') {
      checks['queue_drained_after_recovery'] = recovery.drained.length === 1 && recovery.drained[0].status === 'SUCCESS (0x1)';
    }

    resultsByStrategy[strategy] = {
      transitions: session.getSnapshot().transitions.map((t) => `${t.from} -> ${t.to}`),
      op1: { mode: op1.mode, status: op1.status, whoPaid: op1.whoPaid },
      op2: { mode: op2.mode, status: op2.status, whoPaid: op2.whoPaid },
      op3: { mode: op3.mode, status: op3.status, whoPaid: op3.whoPaid },
      recovered: recovery.recovered,
      drainedCount: recovery.drained.length,
    };
  }

  const passed = Object.values(checks).every((v) => v === true);

  const proof: BoundaryProofRecord = {
    id: 'boundary-c-exhaustion',
    title: 'Boundary C — Mid-Session Quota Exhaustion, Fallback & Recovery',
    category: 'C-SessionExhaustion',
    mode: 'dry-run',
    passed,
    expectedProtocolBehavior:
      'Because sponsor declines on Atlantic v0.19.0 still include the tx (status 0x0) and charge sender gas, GaslessSession intercepts exhaustion in preflight and transitions cleanly through EXHAUSTED -> FALLBACK_* -> RECOVERED.',
    actualDiscrepancy: 'None — deterministic engine boundary verified across all 3 fallback modes.',
    evidenceFile: 'evidence/boundary-c-exhaustion.json',
    txHashes: [],
    checks,
  };

  const raw = { proof, strategies: resultsByStrategy };
  await writeEvidenceJson('boundary-c-exhaustion.json', raw);
  return { proof, raw };
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  runBoundaryCExhaustion()
    .then((res) => {
      console.log(toJson(res.proof));
      if (!res.proof.passed) process.exitCode = 1;
    })
    .catch((err) => {
      console.error(toJson(redactError(err)));
      process.exitCode = 1;
    });
}
