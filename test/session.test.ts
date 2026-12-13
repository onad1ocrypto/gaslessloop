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

  // --- Extended offline coverage (+10 tests) ---

  it('transitions UNACTIVATED -> ACTIVE cleanly on initial activation', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '91'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const session = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, referenceMaxQuotaWei: ethers.parseEther('0.0024') });

    await session.sync();
    assert.equal(session.getState(), 'UNACTIVATED');
    sim.setActivated(true);
    await session.sync();
    assert.equal(session.getState(), 'ACTIVE');
    assert.deepEqual(session.getSnapshot().transitions.map((t) => `${t.from}->${t.to}`), ['UNACTIVATED->ACTIVE']);
  });

  it('transitions ACTIVE -> DEGRADED when quota falls to <= 25% of reference cap', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '92'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    sim.setActivated(true);
    sim.setQuotaWei(ethers.parseEther('0.0040'));

    const session = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, referenceMaxQuotaWei: ethers.parseEther('0.0040') });
    await session.sync();
    assert.equal(session.getState(), 'ACTIVE');

    // Drop to exactly 25% (0.0010 of 0.0040)
    sim.setQuotaWei(ethers.parseEther('0.0010'));
    await session.sync();
    assert.equal(session.getState(), 'DEGRADED');
  });

  it('transitions DEGRADED -> EXHAUSTED when remaining quota drops below next reserve', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '93'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    sim.setActivated(true);
    sim.setQuotaWei(ethers.parseEther('0.0009')); // degraded relative to 0.0040

    const session = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, referenceMaxQuotaWei: ethers.parseEther('0.0040') });
    await session.sync();
    assert.equal(session.getState(), 'DEGRADED');

    // Spending 0.00066 leaves 0.00024 < 0.00066 -> EXHAUSTED
    await session.execute({ label: 'last-sponsored', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    assert.equal(session.getState(), 'EXHAUSTED');
  });

  it('transitions EXHAUSTED -> FALLBACK_QUEUED -> RECOVERED -> ACTIVE explicitly step-by-step', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '94'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    sim.setActivated(true);
    sim.setQuotaWei(0n);

    const session = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, fallbackStrategy: 'queue', referenceMaxQuotaWei: ethers.parseEther('0.0024') });
    await session.sync();
    assert.equal(session.getState(), 'EXHAUSTED');

    await session.execute({ label: 'queued-1', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });
    assert.equal(session.getState(), 'FALLBACK_QUEUED');

    sim.setQuotaWei(ethers.parseEther('0.0030'));
    const rec = await session.recover({ drainQueue: false });
    assert.equal(rec.recovered, true);
    assert.equal(session.getState(), 'RECOVERED');

    await session.sync();
    assert.equal(session.getState(), 'ACTIVE');
  });

  it('transitions EXHAUSTED -> FALLBACK_SELF_PAID when strategy is self-paid', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '95'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    sim.setActivated(true);
    sim.setQuotaWei(ethers.parseEther('0.0001'));

    const session = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, fallbackStrategy: 'self-paid', referenceMaxQuotaWei: ethers.parseEther('0.0024') });
    await session.sync();
    const res = await session.execute({ label: 'sp-op', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });
    assert.equal(session.getState(), 'FALLBACK_SELF_PAID');
    assert.equal(res.type, '0x02');
    assert.equal(res.status, 'SELF_PAID_PREVIEW (0x02)');
  });

  it('transitions EXHAUSTED -> FALLBACK_ABORTED when strategy is abort', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '96'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    sim.setActivated(true);
    sim.setQuotaWei(ethers.parseEther('0.0001'));

    const session = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, fallbackStrategy: 'abort', referenceMaxQuotaWei: ethers.parseEther('0.0024') });
    await session.sync();
    const res = await session.execute({ label: 'abort-op', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });
    assert.equal(session.getState(), 'FALLBACK_ABORTED');
    assert.equal(res.status, 'FALLBACK_ABORTED');
    assert.equal(res.txHash, null);
  });

  it('preserves strict FIFO ordering when draining 3 queued transactions with zero drops', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '97'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    sim.setActivated(true);
    sim.setQuotaWei(0n);

    const session = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, fallbackStrategy: 'queue', referenceMaxQuotaWei: ethers.parseEther('0.0050') });
    await session.sync();

    await session.execute({ label: 'fifo-1', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });
    await session.execute({ label: 'fifo-2', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });
    await session.execute({ label: 'fifo-3', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });
    assert.equal(session.getSnapshot().queuedCount, 3);

    sim.setQuotaWei(ethers.parseEther('0.0050'));
    const rec = await session.recover({ drainQueue: true, broadcast: true });
    assert.equal(rec.drained.length, 3);
    assert.deepEqual(rec.drained.map((d) => d.label), ['fifo-1', 'fifo-2', 'fifo-3']);
    assert.ok(rec.drained.every((d) => d.status === 'SUCCESS (0x1)'));
    assert.equal(session.getSnapshot().queuedCount, 0);
  });

  it('handles exact quota boundary: remaining == reserve exhausts after execution, while remaining > 2*reserve stays ACTIVE', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '98'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    const exactReserve = 66_000n * 10_000_000_000n; // 0.00066 PROS

    // Case 1: quota > 2 * reserve stays ACTIVE after 1 op
    sim.setActivated(true);
    sim.setQuotaWei(exactReserve * 4n);
    const sHealthy = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, referenceMaxQuotaWei: exactReserve * 4n });
    await sHealthy.sync();
    await sHealthy.execute({ label: 'healthy-op', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    assert.equal(sHealthy.getState(), 'ACTIVE');

    // Case 2: quota == exactReserve -> after spending exactReserve, remaining == 0 -> EXHAUSTED
    sim.setQuotaWei(exactReserve);
    const sExact = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, referenceMaxQuotaWei: exactReserve * 4n });
    await sExact.sync();
    await sExact.execute({ label: 'exact-edge-op', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: true });
    assert.equal(sExact.getState(), 'EXHAUSTED');
  });

  it('emits stateChanged and fallbackTriggered events with exact SessionState literals', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '99'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    sim.setActivated(true);
    sim.setQuotaWei(0n);

    const stateEvents: StateTransition[] = [];
    const fallbackEvents: Array<{ strategy: string; opLabel: string; queuedCount: number }> = [];
    const session = new GaslessSession({ rpc: sim.rpc, config, wallet, payer, fallbackStrategy: 'queue' });
    session.on('stateChanged', (t: StateTransition) => stateEvents.push(t));
    session.on('fallbackTriggered', (f: { strategy: string; opLabel: string; queuedCount: number }) => fallbackEvents.push(f));

    await session.sync();
    await session.execute({ label: 'evt-op', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });

    assert.equal(stateEvents.length, 2);
    assert.equal(stateEvents[0].from, 'UNACTIVATED');
    assert.equal(stateEvents[0].to, 'EXHAUSTED');
    assert.equal(stateEvents[1].from, 'EXHAUSTED');
    assert.equal(stateEvents[1].to, 'FALLBACK_QUEUED');
    assert.equal(fallbackEvents.length, 1);
    assert.equal(fallbackEvents[0].strategy, 'queue');
    assert.equal(fallbackEvents[0].opLabel, 'evt-op');
    assert.equal(fallbackEvents[0].queuedCount, 1);
  });

  it('blocks unactivated execution in preflight without broadcasting or consuming nonce', async () => {
    const config = await loadConfig();
    const wallet = new ethers.Wallet('0x' + '9a'.repeat(32));
    const payer = config.contracts.challengeSponsor;
    const sim = createSimulatedRpc(config, wallet.address, payer);
    // Keep unactivated (balance 0 simulation)
    const zeroRpc = {
      ...sim.rpc,
      async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
        if (method === 'eth_getBalance') return '0x0' as T;
        return sim.rpc.call<T>(method, params);
      },
    };
    const runSuccess = referenceAppIface.encodeFunctionData('run', [1n]);
    const session = new GaslessSession({ rpc: zeroRpc, config, wallet, payer });
    const rec = await session.execute({ label: 'unact-op', to: config.contracts.referenceApp, data: runSuccess }, { broadcast: false });

    assert.equal(session.getState(), 'UNACTIVATED');
    assert.equal(rec.status, 'NEEDS_ACTIVATION');
    assert.equal(rec.txHash, null);
  });
});
