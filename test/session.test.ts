import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { ethers } from 'ethers';
import { loadConfig } from '../src/core/config.js';
import { referenceAppIface } from '../src/core/sponsor.js';
import { GaslessSession, type StateTransition } from '../src/core/session.js';
import { createSimulatedRpc } from '../src/cli/index.js';

describe('core/session — GaslessSession state machine, fallbacks, recovery & B-guard', () => {
  it('transitions UNACTIVATED -> ACTIVE -> DEGRADED -> EXHAUSTED -> FALLBACK_QUEUED -> RECOVERED and drains queue', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '66'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);

    const transitions: StateTransition[] = [];
    const session = new GaslessSession({
      rpc: sim.rpc,
      config,
      wallet,
      payer,
      fallbackStrategy: 'queue',
      referenceMaxQuotaWei: ethers.parseEther('0.0022'),
    });
    session.on('stateChanged', (t: StateTransition) => transitions.push(t));

    // Starts unactivated
    await session.sync();
    assert.equal(session.getState(), 'UNACTIVATED');

    // Activate once
    sim.setActivated(true);
    await session.sync();
    assert.equal(session.getState(), 'ACTIVE');

    // Op 1: 0.0022 -> 0.00154 (still ACTIVE)
    const r1 = await session.execute({ label: 'op-1', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    assert.equal(r1.status, 'SUCCESS (0x1)');

    // Op 2: 0.00154 -> 0.00088 (< 2*reserve -> DEGRADED)
    const r2 = await session.execute({ label: 'op-2', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    assert.equal(r2.status, 'SUCCESS (0x1)');
    assert.equal(session.getState(), 'DEGRADED');

    // Op 3: 0.00088 -> 0.00022 (< reserve -> EXHAUSTED)
    await session.execute({ label: 'op-3', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    assert.equal(session.getState(), 'EXHAUSTED');

    // Op 4: caught by preflight -> FALLBACK_QUEUED
    const r4 = await session.execute({ label: 'op-4-queued', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    assert.equal(r4.mode, 'fallback-queued');
    assert.equal(session.getState(), 'FALLBACK_QUEUED');
    assert.equal(session.getSnapshot().queuedCount, 1);

    // Replenish quota -> RECOVERED + drains queued op-4
    sim.setQuotaWei(ethers.parseEther('0.005'));
    const rec = await session.recover({ drainQueue: true, broadcast: true });
    assert.equal(rec.recovered, true);
    assert.equal(rec.drained.length, 1);
    assert.equal(rec.drained[0].label, 'op-4-queued');
    assert.equal(rec.drained[0].status, 'SUCCESS (0x1)');

    const visitedStates = transitions.map((t) => t.to);
    assert.ok(visitedStates.includes('ACTIVE'));
    assert.ok(visitedStates.includes('DEGRADED'));
    assert.ok(visitedStates.includes('EXHAUSTED'));
    assert.ok(visitedStates.includes('FALLBACK_QUEUED'));
    assert.ok(visitedStates.includes('RECOVERED'));
  });

  it('supports fallback strategies self-paid and abort cleanly on exhaustion', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '77'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);

    // Strategy: self-paid (dry-run)
    const sim1 = createSimulatedRpc(config, wallet.address, payer);
    sim1.setActivated(true);
    sim1.setQuotaWei(0n);
    const s1 = new GaslessSession({ rpc: sim1.rpc, config, wallet, payer, fallbackStrategy: 'self-paid' });
    await s1.sync();
    const res1 = await s1.execute({ label: 'op-self-paid', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });
    assert.equal(s1.getState(), 'FALLBACK_SELF_PAID');
    assert.equal(res1.mode, 'fallback-self-paid-0x02');
    assert.equal(res1.type, '0x02');

    // Strategy: abort
    const sim2 = createSimulatedRpc(config, wallet.address, payer);
    sim2.setActivated(true);
    sim2.setQuotaWei(0n);
    const s2 = new GaslessSession({ rpc: sim2.rpc, config, wallet, payer, fallbackStrategy: 'abort' });
    await s2.sync();
    const res2 = await s2.execute({ label: 'op-abort', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });
    assert.equal(s2.getState(), 'FALLBACK_ABORTED');
    assert.equal(res2.mode, 'fallback-aborted');
  });

  it('hard-blocks negative, tamper, or run(0) revert probes on control Account B', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '88'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    sim.setActivated(true);

    const sessionB = new GaslessSession({
      rpc: sim.rpc,
      config,
      wallet,
      accountSlot: 'B',
      payer,
    });

    const runRevert = referenceAppIface.encodeFunctionData('run', [0n]);

    await assert.rejects(
      () => sessionB.execute({ label: 'bad-revert', to: config.contracts.referenceApp, data: runRevert }),
      /HARD BLOCK/
    );
    await assert.rejects(
      () => sessionB.execute({ label: 'bad-value', to: config.contracts.referenceApp, value: 1n }),
      /HARD BLOCK/
    );
    await assert.rejects(
      () => sessionB.execute({ label: 'bad-spoof', to: config.contracts.referenceApp, payerData: '0x1234' }),
      /HARD BLOCK/
    );
  });
});
