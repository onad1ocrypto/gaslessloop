import { EventEmitter } from 'node:events';
import { ethers } from 'ethers';
import {
  assertNotControlAccountB,
  identifySponsorKind,
  redactError,
  type AccountSlot,
  type GaslessLoopConfig,
} from './config.js';
import type { RpcClient } from './rpc.js';
import { activateOnce, checkActivation, type ActivationResult, type ActivationStatus } from './activation.js';
import {
  captureStateSnapshot,
  inspectTransactionForensics,
  preflightSponsor,
  referenceAppIface,
  submitSponsoredTransaction,
  type PreflightResult,
  type SponsoredStepResult,
  type StateSnapshot,
  type TxForensics,
} from './sponsor.js';

export type SessionState =
  | 'UNACTIVATED'
  | 'ACTIVE'
  | 'DEGRADED'
  | 'EXHAUSTED'
  | 'FALLBACK_SELF_PAID'
  | 'FALLBACK_QUEUED'
  | 'FALLBACK_ABORTED'
  | 'RECOVERED';

export type FallbackStrategy = 'self-paid' | 'queue' | 'abort';

export interface SessionOperation {
  label: string;
  to: string;
  data?: string;
  value?: bigint;
  payerData?: string;
  explicitGasLimit?: bigint | null;
  /** Mark true for negative/tamper/revert probes so Account B guard can block them. */
  isNegativeProbe?: boolean;
}

export interface QueuedOperation {
  id: string;
  queuedAt: string;
  reason: string;
  op: SessionOperation;
}

export interface StateTransition {
  from: SessionState;
  to: SessionState;
  reason: string;
  timestamp: string;
  quotaRemainingWei: bigint | null;
  quotaReferenceMaxWei: bigint | null;
}

export interface OperationRecord {
  id: string;
  timestamp: string;
  label: string;
  mode: 'sponsored-0x53' | 'fallback-self-paid-0x02' | 'fallback-queued' | 'fallback-aborted' | 'activation-0x02';
  broadcast: boolean;
  stateAfter: SessionState;
  sender: string;
  to: string;
  payer: string | null;
  txHash: string | null;
  explorerUrl: string | null;
  status: string;
  type: string;
  gasUsed: bigint | null;
  effectiveGasPriceGwei: string | null;
  upfrontReservePros: string | null;
  actualGasFeePros: string | null;
  whoPaid: string;
  quotaBeforeWei: bigint | null;
  quotaAfterWei: bigint | null;
  note: string;
  preflight?: PreflightResult;
  step?: SponsoredStepResult;
  forensics?: TxForensics;
}

export interface SessionConfig {
  rpc: RpcClient;
  config: GaslessLoopConfig;
  wallet: ethers.Wallet;
  accountSlot?: AccountSlot;
  payer: string;
  fallbackStrategy?: FallbackStrategy;
  /** Fraction (0..1) of reference max quota below which session enters DEGRADED. Default 0.25. */
  degradedRatio?: number;
  /** Reference max budget for percentage meter (auto-inferred from initial quota or sponsor default). */
  referenceMaxQuotaWei?: bigint;
}

export interface SessionSnapshot {
  state: SessionState;
  sender: string;
  accountSlot: AccountSlot | null;
  payer: string;
  payerKind: 'faucet' | 'challenge' | 'targeted' | 'custom';
  fallbackStrategy: FallbackStrategy;
  activation: ActivationStatus | null;
  quotaRemainingWei: bigint | null;
  quotaRemainingPros: string | null;
  quotaReferenceMaxWei: bigint | null;
  quotaPercent: number | null;
  senderBalanceWei: bigint | null;
  senderBalancePros: string | null;
  latestBlock: bigint | null;
  queuedCount: number;
  queuedOps: QueuedOperation[];
  transitions: StateTransition[];
  history: OperationRecord[];
}

const RUN_ZERO_DATA = referenceAppIface.encodeFunctionData('run', [0n]).toLowerCase();

/**
 * GaslessLoop Session State Machine
 *
 * Lifecycle:
 *   UNACTIVATED -> ACTIVE -> DEGRADED -> EXHAUSTED -> FALLBACK_(SELF_PAID|QUEUED|ABORTED) -> RECOVERED
 *
 * Designed as the single reusable engine called by both the CLI and local Web UI.
 */
export class GaslessSession extends EventEmitter {
  private readonly rpc: RpcClient;
  private readonly config: GaslessLoopConfig;
  private readonly wallet: ethers.Wallet;
  private readonly accountSlot: AccountSlot | null;
  private payer: string;
  private fallbackStrategy: FallbackStrategy;
  private readonly degradedRatio: number;

  private state: SessionState = 'UNACTIVATED';
  private activation: ActivationStatus | null = null;
  private lastSnapshot: StateSnapshot | null = null;
  private quotaRemainingWei: bigint | null = null;
  private quotaReferenceMaxWei: bigint | null;
  private readonly transitions: StateTransition[] = [];
  private readonly history: OperationRecord[] = [];
  private readonly queue: QueuedOperation[] = [];
  private opSeq = 0;

  constructor(opts: SessionConfig) {
    super();
    this.rpc = opts.rpc;
    this.config = opts.config;
    this.wallet = opts.wallet;
    this.accountSlot = opts.accountSlot ?? null;
    this.payer = ethers.getAddress(opts.payer);
    this.fallbackStrategy = opts.fallbackStrategy ?? 'self-paid';
    this.degradedRatio = opts.degradedRatio ?? 0.25;
    this.quotaReferenceMaxWei = opts.referenceMaxQuotaWei ?? null;
  }

  public getState(): SessionState {
    return this.state;
  }

  public getFallbackStrategy(): FallbackStrategy {
    return this.fallbackStrategy;
  }

  public setFallbackStrategy(strategy: FallbackStrategy): void {
    this.fallbackStrategy = strategy;
    this.emit('strategyChanged', { strategy });
  }

  public setPayer(newPayer: string): void {
    this.payer = ethers.getAddress(newPayer);
    this.quotaReferenceMaxWei = null;
    this.emit('payerChanged', { payer: this.payer });
  }

  public getSnapshot(): SessionSnapshot {
    const payerKind = identifySponsorKind(this.config, this.payer);
    const quotaPercent =
      this.quotaRemainingWei !== null &&
      this.quotaReferenceMaxWei !== null &&
      this.quotaReferenceMaxWei > 0n
        ? Math.min(100, Math.max(0, Number((this.quotaRemainingWei * 10_000n) / this.quotaReferenceMaxWei) / 100))
        : null;

    return {
      state: this.state,
      sender: this.wallet.address,
      accountSlot: this.accountSlot,
      payer: this.payer,
      payerKind,
      fallbackStrategy: this.fallbackStrategy,
      activation: this.activation,
      quotaRemainingWei: this.quotaRemainingWei,
      quotaRemainingPros: this.quotaRemainingWei !== null ? ethers.formatEther(this.quotaRemainingWei) : null,
      quotaReferenceMaxWei: this.quotaReferenceMaxWei,
      quotaPercent,
      senderBalanceWei: this.lastSnapshot?.senderBalanceWei ?? this.activation?.balanceWei ?? null,
      senderBalancePros: this.lastSnapshot?.senderBalancePros ?? this.activation?.balancePros ?? null,
      latestBlock: this.lastSnapshot?.blockNumber ?? null,
      queuedCount: this.queue.length,
      queuedOps: [...this.queue],
      transitions: [...this.transitions],
      history: [...this.history],
    };
  }

  private transition(to: SessionState, reason: string): void {
    if (this.state === to) return;
    const entry: StateTransition = {
      from: this.state,
      to,
      reason,
      timestamp: new Date().toISOString(),
      quotaRemainingWei: this.quotaRemainingWei,
      quotaReferenceMaxWei: this.quotaReferenceMaxWei,
    };
    this.state = to;
    this.transitions.push(entry);
    this.emit('stateChanged', entry);
  }

  private extractQuotaWei(snap: StateSnapshot): bigint | null {
    if (snap.payerKind === 'challenge' && snap.challengeQuota?.remainingWei !== undefined) {
      return snap.challengeQuota.remainingWei;
    }
    if (snap.payerKind === 'faucet' && snap.faucetAllowance?.remainingWei !== undefined) {
      return snap.faucetAllowance.remainingWei;
    }
    return null;
  }

  private updateQuotaMetrics(snap: StateSnapshot): void {
    this.lastSnapshot = snap;
    const q = this.extractQuotaWei(snap);
    this.quotaRemainingWei = q;
    if (q !== null) {
      if (this.quotaReferenceMaxWei === null) {
        if (snap.payerKind === 'faucet') {
          this.quotaReferenceMaxWei = q > ethers.parseEther('0.01') ? q : ethers.parseEther('0.01');
        } else if (snap.payerKind === 'challenge') {
          this.quotaReferenceMaxWei = q > ethers.parseEther('0.02') ? q : ethers.parseEther('0.02');
        } else {
          this.quotaReferenceMaxWei = q > 0n ? q : 1n;
        }
      } else if (q > this.quotaReferenceMaxWei) {
        this.quotaReferenceMaxWei = q;
      }
    }
    this.emit('quotaUpdated', {
      payerKind: snap.payerKind,
      remainingWei: this.quotaRemainingWei,
      maxWei: this.quotaReferenceMaxWei,
      blockNumber: snap.blockNumber,
    });
  }

  private evaluateQuotaHealth(minReserveWei?: bigint): void {
    if (!this.activation?.activated) {
      this.transition('UNACTIVATED', 'Account not yet activated on-chain.');
      return;
    }
    if (this.quotaRemainingWei === null) {
      // TargetedSponsor or custom sponsor without per-sender quota meter
      if (this.state === 'UNACTIVATED') {
        this.transition('ACTIVE', 'Account activated; sponsor does not enforce per-sender quota.');
      }
      return;
    }

    const needed = minReserveWei ?? 1n;
    if (this.quotaRemainingWei === 0n || this.quotaRemainingWei < needed) {
      if (
        this.state !== 'EXHAUSTED' &&
        !this.state.startsWith('FALLBACK_')
      ) {
        this.transition(
          'EXHAUSTED',
          `Sponsor quota (${ethers.formatEther(this.quotaRemainingWei)} PROS) is below required reserve (${ethers.formatEther(needed)} PROS).`
        );
      }
      return;
    }

    // Check if recovering from exhaustion / fallback
    if (this.state === 'EXHAUSTED' || this.state.startsWith('FALLBACK_')) {
      this.transition(
        'RECOVERED',
        `Sponsor quota restored (${ethers.formatEther(this.quotaRemainingWei)} PROS >= ${ethers.formatEther(needed)} PROS).`
      );
      return;
    }

    const refMax = this.quotaReferenceMaxWei ?? this.quotaRemainingWei;
    const degradedThreshold =
      refMax > 0n ? BigInt(Math.floor(Number(refMax) * this.degradedRatio)) : 0n;
    const lowByReserve = minReserveWei !== undefined && this.quotaRemainingWei < minReserveWei * 2n;

    if (this.quotaRemainingWei <= degradedThreshold || lowByReserve) {
      this.transition(
        'DEGRADED',
        `Sponsor quota running low (${ethers.formatEther(this.quotaRemainingWei)} PROS remaining).`
      );
    } else if (this.state === 'UNACTIVATED' || this.state === 'DEGRADED' || this.state === 'RECOVERED') {
      this.transition(
        'ACTIVE',
        `Session ready with ${ethers.formatEther(this.quotaRemainingWei)} PROS sponsor budget.`
      );
    }
  }

  /**
   * Refreshes on-chain activation status, sender balance, and sponsor quota.
   */
  public async sync(target?: string): Promise<SessionSnapshot> {
    this.activation = await checkActivation(this.rpc, this.config, this.wallet.address);
    const snap = await captureStateSnapshot(this.rpc, this.config, this.wallet.address, this.payer, {
      target: target ?? this.config.contracts.referenceApp,
    });
    this.updateQuotaMetrics(snap);
    this.evaluateQuotaHealth();
    return this.getSnapshot();
  }

  /**
   * Ensures account is activated ("Activate once, run gasless after").
   */
  public async ensureActivated(options: { broadcast?: boolean } = {}): Promise<ActivationResult> {
    const res = await activateOnce(this.rpc, this.config, this.wallet, {
      broadcast: Boolean(options.broadcast),
    });
    this.activation = res.checkBefore;

    if (res.status === 'ALREADY_ACTIVATED' || res.status === 'ACTIVATED_OK') {
      if (res.status === 'ACTIVATED_OK') {
        const record: OperationRecord = {
          id: `op-${++this.opSeq}`,
          timestamp: new Date().toISOString(),
          label: 'one-time-activation',
          mode: 'activation-0x02',
          broadcast: true,
          stateAfter: 'ACTIVE',
          sender: this.wallet.address,
          to: this.wallet.address,
          payer: null,
          txHash: res.txHash ?? null,
          explorerUrl: res.explorerUrl ?? null,
          status: 'SUCCESS (0x1)',
          type: '0x02',
          gasUsed: 21000n,
          effectiveGasPriceGwei: null,
          upfrontReservePros: null,
          actualGasFeePros: res.checkBefore.estimatedActivationFeePros,
          whoPaid: `Sender (${this.wallet.address}) [1-time activation]`,
          quotaBeforeWei: this.quotaRemainingWei,
          quotaAfterWei: this.quotaRemainingWei,
          note: res.note,
        };
        this.history.push(record);
        this.emit('txLifecycle', { stage: 'confirmed', record });
      }
      await this.sync();
    } else {
      this.transition('UNACTIVATED', res.note);
    }

    return res;
  }

  private guardControlAccountB(op: SessionOperation): void {
    if (this.accountSlot !== 'B') return;
    const isNegative =
      op.isNegativeProbe ||
      (op.value !== undefined && op.value > 0n) ||
      (op.payerData !== undefined && op.payerData !== '0x' && op.payerData !== '') ||
      (op.data !== undefined && op.data.toLowerCase() === RUN_ZERO_DATA);
    if (isNegative) {
      assertNotControlAccountB('B', `negative/revert/tamper operation "${op.label}"`);
    }
  }

  /**
   * Executes one operation through the GaslessLoop session engine:
   * 1. Enforces Account B safety guard.
   * 2. Runs preflightSponsor to check activation, vault health, gas sizing (+20%), and quota.
   * 3. On quota exhaustion, transitions ACTIVE/DEGRADED -> EXHAUSTED -> FALLBACK_* and runs strategy.
   * 4. Otherwise signs/submits 0x53 (dry-run by default unless `broadcast: true`) and logs attribution.
   */
  public async execute(
    op: SessionOperation,
    options: { broadcast?: boolean; forceSendOnPreflightDecline?: boolean } = {}
  ): Promise<OperationRecord> {
    this.guardControlAccountB(op);
    const broadcast = Boolean(options.broadcast);
    const opId = `op-${++this.opSeq}`;

    if (!this.activation) {
      await this.sync(op.to);
    }

    const preflight = await preflightSponsor(this.rpc, this.config, {
      sender: this.wallet.address,
      payer: this.payer,
      to: op.to,
      data: op.data,
      value: op.value ?? 0n,
      payerData: op.payerData ?? '0x',
      explicitGasLimit: op.explicitGasLimit ?? null,
    });

    const quotaBeforeWei = this.extractQuotaWei(preflight.snapshotBefore);
    this.updateQuotaMetrics(preflight.snapshotBefore);

    if (!preflight.snapshotBefore.isLikelyActivated) {
      this.transition('UNACTIVATED', preflight.reason);
      const record: OperationRecord = {
        id: opId,
        timestamp: new Date().toISOString(),
        label: op.label,
        mode: 'fallback-aborted',
        broadcast: false,
        stateAfter: this.state,
        sender: this.wallet.address,
        to: preflight.to,
        payer: this.payer,
        txHash: null,
        explorerUrl: null,
        status: 'NEEDS_ACTIVATION',
        type: '0x53',
        gasUsed: null,
        effectiveGasPriceGwei: null,
        upfrontReservePros: preflight.gasPlan.upfrontReservePros,
        actualGasFeePros: null,
        whoPaid: 'None (blocked in preflight)',
        quotaBeforeWei,
        quotaAfterWei: quotaBeforeWei,
        note: preflight.reason,
        preflight,
      };
      this.history.push(record);
      this.emit('txLifecycle', { stage: 'preflight', record });
      return record;
    }

    // Handle exhaustion / sponsor decline cleanly BEFORE wasting sender gas or nonce
    const isExhaustion =
      preflight.decisionCode === 'QUOTA_EXHAUSTED' ||
      preflight.decisionCode === 'SPONSOR_WITHDRAW_PENDING' ||
      preflight.decisionCode === 'SPONSOR_GASPRICE_TOO_HIGH' ||
      (preflight.decisionCode === 'WILLPAY_DECLINED' && quotaBeforeWei !== null && quotaBeforeWei < preflight.gasPlan.upfrontReserveWei);

    if (!preflight.approved && isExhaustion && !options.forceSendOnPreflightDecline) {
      this.transition('EXHAUSTED', preflight.reason);
      return this.handleFallback(opId, op, preflight, quotaBeforeWei, broadcast);
    }

    if (!preflight.approved && !options.forceSendOnPreflightDecline) {
      const record: OperationRecord = {
        id: opId,
        timestamp: new Date().toISOString(),
        label: op.label,
        mode: 'fallback-aborted',
        broadcast: false,
        stateAfter: this.state,
        sender: this.wallet.address,
        to: preflight.to,
        payer: this.payer,
        txHash: null,
        explorerUrl: null,
        status: `PREFLIGHT_DECLINED (${preflight.decisionCode})`,
        type: '0x53',
        gasUsed: null,
        effectiveGasPriceGwei: null,
        upfrontReservePros: preflight.gasPlan.upfrontReservePros,
        actualGasFeePros: null,
        whoPaid: 'None (prevented sender gas loss via preflight)',
        quotaBeforeWei,
        quotaAfterWei: quotaBeforeWei,
        note: preflight.reason,
        preflight,
      };
      this.history.push(record);
      this.emit('txLifecycle', { stage: 'preflight', record });
      return record;
    }

    // Approved (or explicit boundary probe forcing submission)
    this.evaluateQuotaHealth(preflight.gasPlan.upfrontReserveWei);

    const step = await submitSponsoredTransaction(
      this.rpc,
      this.config,
      this.wallet,
      {
        label: op.label,
        payer: this.payer,
        to: op.to,
        data: op.data,
        value: op.value ?? 0n,
        payerData: op.payerData ?? '0x',
        explicitGasLimit: op.explicitGasLimit ?? null,
      },
      { broadcast }
    );

    const snapAfter = step.snapshotAfter ?? step.snapshotBefore;
    this.updateQuotaMetrics(snapAfter);
    const quotaAfterWei = this.extractQuotaWei(snapAfter);

    // If sponsor declined on-chain during broadcast, transition to EXHAUSTED
    if (step.forensics?.classification === 'SPONSOR_DECLINED_AT_EXECUTION') {
      this.transition('EXHAUSTED', 'Sponsor declined on-chain; sender paid gas for failed 0x53 tx.');
    } else {
      this.evaluateQuotaHealth(preflight.gasPlan.upfrontReserveWei);
    }

    const f = step.forensics;
    const record: OperationRecord = {
      id: opId,
      timestamp: new Date().toISOString(),
      label: op.label,
      mode: 'sponsored-0x53',
      broadcast,
      stateAfter: this.state,
      sender: this.wallet.address,
      to: step.to,
      payer: step.payer,
      txHash: f?.txHash ?? step.broadcastHash ?? step.precomputedTxHash,
      explorerUrl: f?.explorerUrl ?? (broadcast ? `${this.config.network.explorerUrl}/tx/${step.precomputedTxHash}` : null),
      status: f ? f.status ?? step.outcome : step.outcome,
      type: f?.type ?? '0x53',
      gasUsed: f?.gasUsed ?? null,
      effectiveGasPriceGwei: f?.effectiveGasPriceGwei ?? ethers.formatUnits(preflight.gasPlan.maxFeePerGas, 'gwei'),
      upfrontReservePros: preflight.gasPlan.upfrontReservePros,
      actualGasFeePros: f?.actualGasFeePros ?? null,
      whoPaid: f?.feeBearer ?? (broadcast ? step.outcome : `Payer (${step.payer}) [dry-run preview]`),
      quotaBeforeWei,
      quotaAfterWei,
      note: f?.protocolBehaviorNote ?? step.note ?? preflight.reason,
      preflight,
      step,
      forensics: f,
    };

    this.history.push(record);
    this.emit('txLifecycle', { stage: broadcast ? 'confirmed' : 'signed', record });
    return record;
  }

  private async handleFallback(
    opId: string,
    op: SessionOperation,
    preflight: PreflightResult,
    quotaBeforeWei: bigint | null,
    broadcast: boolean
  ): Promise<OperationRecord> {
    if (this.fallbackStrategy === 'abort') {
      this.transition('FALLBACK_ABORTED', `Quota exhausted; strategy=abort stopped "${op.label}".`);
      this.emit('fallbackTriggered', {
        strategy: 'abort',
        reason: preflight.reason,
        opLabel: op.label,
        queuedCount: this.queue.length,
      });
      const record: OperationRecord = {
        id: opId,
        timestamp: new Date().toISOString(),
        label: op.label,
        mode: 'fallback-aborted',
        broadcast: false,
        stateAfter: this.state,
        sender: this.wallet.address,
        to: preflight.to,
        payer: this.payer,
        txHash: null,
        explorerUrl: null,
        status: 'FALLBACK_ABORTED',
        type: '0x53',
        gasUsed: null,
        effectiveGasPriceGwei: null,
        upfrontReservePros: preflight.gasPlan.upfrontReservePros,
        actualGasFeePros: null,
        whoPaid: 'None (aborted safely before broadcast)',
        quotaBeforeWei,
        quotaAfterWei: quotaBeforeWei,
        note: `Fallback=abort: ${preflight.reason}`,
        preflight,
      };
      this.history.push(record);
      this.emit('txLifecycle', { stage: 'fallback', record });
      return record;
    }

    if (this.fallbackStrategy === 'queue') {
      const qItem: QueuedOperation = {
        id: opId,
        queuedAt: new Date().toISOString(),
        reason: preflight.reason,
        op,
      };
      this.queue.push(qItem);
      this.transition('FALLBACK_QUEUED', `Quota exhausted; queued "${op.label}" (${this.queue.length} queued).`);
      this.emit('fallbackTriggered', {
        strategy: 'queue',
        reason: preflight.reason,
        opLabel: op.label,
        queuedCount: this.queue.length,
      });
      const record: OperationRecord = {
        id: opId,
        timestamp: new Date().toISOString(),
        label: op.label,
        mode: 'fallback-queued',
        broadcast: false,
        stateAfter: this.state,
        sender: this.wallet.address,
        to: preflight.to,
        payer: this.payer,
        txHash: null,
        explorerUrl: null,
        status: `QUEUED (#${this.queue.length})`,
        type: '0x53',
        gasUsed: null,
        effectiveGasPriceGwei: null,
        upfrontReservePros: preflight.gasPlan.upfrontReservePros,
        actualGasFeePros: null,
        whoPaid: 'Deferred until sponsor quota recovers',
        quotaBeforeWei,
        quotaAfterWei: quotaBeforeWei,
        note: `Fallback=queue: deferred until quota recovery (${preflight.reason})`,
        preflight,
      };
      this.history.push(record);
      this.emit('txLifecycle', { stage: 'queued', record });
      return record;
    }

    // Strategy: 'self-paid' (ordinary EIP-1559 0x02 transaction paid by sender)
    this.transition('FALLBACK_SELF_PAID', `Quota exhausted; falling back to self-paid EIP-1559 tx for "${op.label}".`);
    this.emit('fallbackTriggered', {
      strategy: 'self-paid',
      reason: preflight.reason,
      opLabel: op.label,
      queuedCount: this.queue.length,
    });

    if (!broadcast) {
      const record: OperationRecord = {
        id: opId,
        timestamp: new Date().toISOString(),
        label: op.label,
        mode: 'fallback-self-paid-0x02',
        broadcast: false,
        stateAfter: this.state,
        sender: this.wallet.address,
        to: preflight.to,
        payer: null,
        txHash: null,
        explorerUrl: null,
        status: 'SELF_PAID_PREVIEW (0x02)',
        type: '0x02',
        gasUsed: null,
        effectiveGasPriceGwei: ethers.formatUnits(preflight.gasPlan.maxFeePerGas, 'gwei'),
        upfrontReservePros: preflight.gasPlan.upfrontReservePros,
        actualGasFeePros: null,
        whoPaid: `Sender (${this.wallet.address}) [self-paid fallback preview]`,
        quotaBeforeWei,
        quotaAfterWei: quotaBeforeWei,
        note: `Fallback=self-paid preview: sponsor quota exhausted; would send standard 0x02 tx paid by sender.`,
        preflight,
      };
      this.history.push(record);
      this.emit('txLifecycle', { stage: 'fallback', record });
      return record;
    }

    if (!this.rpc.provider) {
      throw new Error('Cannot broadcast self-paid fallback without a live JsonRpcProvider.');
    }

    const before = preflight.snapshotBefore;
    const connected = this.wallet.connect(this.rpc.provider);
    try {
      const txResp = await connected.sendTransaction({
        to: preflight.to,
        data: preflight.data,
        value: preflight.valueWei,
        gasLimit: preflight.gasPlan.gasLimit,
        maxFeePerGas: preflight.gasPlan.maxFeePerGas,
        maxPriorityFeePerGas: preflight.gasPlan.maxPriorityFeePerGas,
      });

      const deadline = Date.now() + this.config.gas.receiptTimeoutSeconds * 1000;
      let receipt: unknown = null;
      while (Date.now() < deadline && !receipt) {
        receipt = await this.rpc.call('eth_getTransactionReceipt', [txResp.hash]);
        if (!receipt) await new Promise((r) => setTimeout(r, 2000));
      }

      const after = await captureStateSnapshot(this.rpc, this.config, this.wallet.address, this.payer, {
        target: preflight.to,
      });
      this.updateQuotaMetrics(after);
      const quotaAfterWei = this.extractQuotaWei(after);

      const forensics = receipt
        ? await inspectTransactionForensics(this.rpc, this.config, txResp.hash, { before, after })
        : undefined;

      const record: OperationRecord = {
        id: opId,
        timestamp: new Date().toISOString(),
        label: op.label,
        mode: 'fallback-self-paid-0x02',
        broadcast: true,
        stateAfter: this.state,
        sender: this.wallet.address,
        to: preflight.to,
        payer: null,
        txHash: txResp.hash,
        explorerUrl: `${this.config.network.explorerUrl}/tx/${txResp.hash}`,
        status: forensics?.status ?? 'INCONCLUSIVE_TIMEOUT',
        type: forensics?.type ?? '0x02',
        gasUsed: forensics?.gasUsed ?? null,
        effectiveGasPriceGwei: forensics?.effectiveGasPriceGwei ?? null,
        upfrontReservePros: preflight.gasPlan.upfrontReservePros,
        actualGasFeePros: forensics?.actualGasFeePros ?? null,
        whoPaid: forensics?.feeBearer ?? `Sender (${this.wallet.address})`,
        quotaBeforeWei,
        quotaAfterWei,
        note: forensics?.protocolBehaviorNote ?? 'Self-paid 0x02 fallback transaction submitted.',
        preflight,
        forensics,
      };
      this.history.push(record);
      this.emit('txLifecycle', { stage: 'confirmed', record });
      return record;
    } catch (err) {
      const red = redactError(err);
      const record: OperationRecord = {
        id: opId,
        timestamp: new Date().toISOString(),
        label: op.label,
        mode: 'fallback-self-paid-0x02',
        broadcast: true,
        stateAfter: this.state,
        sender: this.wallet.address,
        to: preflight.to,
        payer: null,
        txHash: null,
        explorerUrl: null,
        status: 'SELF_PAID_FAILED',
        type: '0x02',
        gasUsed: null,
        effectiveGasPriceGwei: null,
        upfrontReservePros: preflight.gasPlan.upfrontReservePros,
        actualGasFeePros: null,
        whoPaid: 'None (RPC rejected)',
        quotaBeforeWei,
        quotaAfterWei: quotaBeforeWei,
        note: `Self-paid fallback error: ${red.message}`,
        preflight,
      };
      this.history.push(record);
      this.emit('txLifecycle', { stage: 'fallback', record });
      return record;
    }
  }

  /**
   * Checks whether sponsor quota has recovered (e.g. new 24h FaucetSponsor epoch, ChallengeSponsor
   * top-up, or switched payer) and optionally drains any queued operations.
   */
  public async recover(options: {
    minReserveWei?: bigint;
    drainQueue?: boolean;
    broadcast?: boolean;
  } = {}): Promise<{ recovered: boolean; state: SessionState; drained: OperationRecord[] }> {
    const snap = await captureStateSnapshot(this.rpc, this.config, this.wallet.address, this.payer);
    this.updateQuotaMetrics(snap);
    this.evaluateQuotaHealth(options.minReserveWei);

    const recovered = this.state === 'RECOVERED' || this.state === 'ACTIVE';
    const drained: OperationRecord[] = [];

    if (recovered && options.drainQueue && this.queue.length > 0) {
      const pending = this.queue.splice(0, this.queue.length);
      for (const item of pending) {
        const rec = await this.execute(item.op, { broadcast: Boolean(options.broadcast) });
        drained.push(rec);
      }
    }

    return { recovered, state: this.state, drained };
  }
}
