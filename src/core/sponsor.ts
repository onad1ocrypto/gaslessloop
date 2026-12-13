import { ethers } from 'ethers';
import {
  identifySponsorKind,
  redactError,
  type GaslessLoopConfig,
  type RedactedError,
} from './config.js';
import type { RpcClient } from './rpc.js';
import {
  MAX_UINT64,
  PAYMENT_CONTEXT_TUPLE,
  buildPaymentContext,
  encodeWillPayCalldata,
  isCanonicalWillPayTrue,
  signSponsoredTransaction,
  type SponsoredTxInput,
} from './tx53.js';

export const TOPIC_QUOTA_SPONSORED =
  '0x7aeb3a6fc5527c1e9210b99d13a68b8456610b8d2d24aa64cf8ae060a911f372';
export const TOPIC_TARGETED_SPONSORED =
  '0xb0cea34ae7776e233b4853d167b84e1b3c2cf280c406f3686b704fe85a9cf47b';
export const TOPIC_CHALLENGE_QUOTA_RESERVED = ethers.id(
  'QuotaReserved(address,uint64,uint256,uint256)'
);

export const CHALLENGE_DECISIONS = [
  'Approved',
  'Paused',
  'WrongChain',
  'SenderMismatch',
  'NotSingleCall',
  'WrongTarget',
  'NonZeroValue',
  'WrongSelector',
  'GasLimitTooHigh',
  'InsufficientBudget',
] as const;

export type ChallengeDecisionName = (typeof CHALLENGE_DECISIONS)[number] | string;

export const challengeIface = new ethers.Interface([
  'function remainingBudgetWei(address account) view returns (uint256)',
  'function granted(address account) view returns (bool)',
  'function paused() view returns (bool)',
  'function allowedTarget() view returns (address)',
  'function allowedSelector() view returns (bytes4)',
  'function maxGasLimitPerTx() view returns (uint64)',
  'function vaultStatus() view returns (uint256 lockedWei, uint256 maxGasPriceWei, uint256 pendingExitWei, uint256 exitReadyBlock)',
  `function checkPayment(${PAYMENT_CONTEXT_TUPLE} ctx) view returns (uint8 decision, uint256 reserveWei, uint256 remainingWei)`,
]);

export const registryIface = new ethers.Interface([
  'function lockedBalanceOf(address sponsor) view returns (uint256)',
  'function maxGasPriceOf(address sponsor) view returns (uint256)',
  'function withdrawalOf(address sponsor) view returns (uint256 amount, uint256 readyBlock)',
]);

export const faucetIface = new ethers.Interface([
  'function allowanceOf(address user) view returns (uint256 remainingWei, uint256 periodId)',
  'function periodSeconds() view returns (uint256)',
  'function currentPeriod() view returns (uint256)',
  'function lockedBalance() view returns (uint256)',
]);

export const targetedIface = new ethers.Interface([
  'function sponsoredTarget(address target) view returns (address)',
  'function lockedBalance() view returns (uint256)',
]);

export const referenceAppIface = new ethers.Interface([
  'function run(uint256 input) returns (uint256)',
  'function ping() returns (bool)',
]);

const abiCoder = ethers.AbiCoder.defaultAbiCoder();

export interface ChallengeQuotaRead {
  account: string;
  blockTag: string;
  remainingWei?: bigint;
  remainingPros?: string;
  granted?: boolean;
  error?: string;
}

export interface FaucetAllowanceRead {
  remainingWei: bigint;
  remainingPros: string;
  periodId: bigint;
  periodSeconds?: bigint;
}

export interface RegistryVaultStatus {
  lockedBalanceWei: bigint;
  lockedBalancePros: string;
  maxGasPriceWei: bigint | null;
  maxGasPriceGwei: string | null;
  pendingWithdrawWei: bigint;
  withdrawReadyBlock: bigint;
  isExiting: boolean;
}

export interface StateSnapshot {
  sender: string;
  senderBalanceWei: bigint;
  senderBalancePros: string;
  latestNonce: bigint;
  pendingNonce: bigint;
  isLikelyActivated: boolean;
  payer: string | null;
  payerKind: 'faucet' | 'challenge' | 'targeted' | 'custom' | null;
  blockNumber: bigint | null;
  faucetAllowance: FaucetAllowanceRead | null;
  targetedTargetAllowed: { target: string; allowed: boolean } | null;
  challengeQuota: ChallengeQuotaRead | null;
  registryVault: RegistryVaultStatus | null;
}

export interface GasPlan {
  estimatedGas: bigint | null;
  estimationError: RedactedError | null;
  gasLimit: bigint;
  bufferPercent: number;
  maxFeePerGas: bigint;
  maxPriorityFeePerGas: bigint;
  baseFeePerGas: bigint;
  networkGasPrice: bigint;
  upfrontReserveWei: bigint;
  upfrontReservePros: string;
}

export interface PreflightResult {
  approved: boolean;
  reason: string;
  decisionCode: string;
  payer: string;
  payerKind: 'faucet' | 'challenge' | 'targeted' | 'custom';
  sender: string;
  to: string;
  valueWei: bigint;
  data: string;
  payerData: string;
  nonce: bigint;
  gasPlan: GasPlan;
  willPayReturnedTrue: boolean | null;
  challengeCheck: {
    decision: ChallengeDecisionName;
    approved: boolean;
    reserveWei: bigint;
    remainingWei: bigint;
  } | null;
  snapshotBefore: StateSnapshot;
  warnings: string[];
}

export type DecodedSponsorLog =
  | {
      kind: 'QUOTA_SPONSOR_LOG';
      payer: string;
      sender: string | null;
      period: bigint | null;
      txCount: bigint;
      upfrontReservedWei: bigint;
      upfrontReservedPros: string;
      remainingAllowanceWei: bigint;
      remainingAllowancePros: string;
    }
  | {
      kind: 'CHALLENGE_QUOTA_RESERVED';
      payer: string;
      sender: string | null;
      nonce: bigint | null;
      reservedWei: bigint;
      reservedPros: string;
      remainingWei: bigint;
      remainingPros: string;
    }
  | {
      kind: 'TARGETED_SPONSOR_LOG';
      payer: string;
      sender: string | null;
      target: string | null;
      mode: bigint | null;
      gasLimitLogged: bigint | null;
    };

export type FeeClassification =
  | 'SPONSORED_EXECUTION_SUCCESS'
  | 'SPONSORED_EXECUTION_REVERTED'
  | 'SPONSOR_DECLINED_AT_EXECUTION'
  | 'SELF_PAID_STANDARD_TX'
  | 'SELF_PAID_REVERTED_TX'
  | 'SPONSORED_FEE_ATTRIBUTION_UNRESOLVED';

export interface TxForensics {
  found: boolean;
  txHash: string;
  explorerUrl: string;
  blockNumber?: bigint;
  transactionIndex?: number;
  type?: string;
  status?: string;
  statusRaw?: number;
  sender?: string;
  to?: string | null;
  payer?: string | null;
  gasLimit?: bigint | null;
  gasUsed?: bigint;
  effectiveGasPriceWei?: bigint;
  effectiveGasPriceGwei?: string;
  upfrontBudgetWei?: bigint | null;
  upfrontBudgetPros?: string | null;
  actualGasFeeWei?: bigint;
  actualGasFeePros?: string;
  senderDeltaWei?: bigint | null;
  senderDeltaPros?: string | null;
  senderDeltaSource?: string;
  feeBearer?: string;
  classification?: FeeClassification;
  sponsorApproved?: boolean | null;
  sponsorDecisionSource?: string | null;
  sponsorLogs?: DecodedSponsorLog[];
  protocolBehaviorNote?: string;
  note?: string;
}

export type StepOutcome =
  | 'PREVIEW_ONLY'
  | 'INCLUDED'
  | 'REJECTED_BEFORE_INCLUSION'
  | 'INCONCLUSIVE_TIMEOUT';

export interface SponsoredStepResult {
  label: string;
  chainId: number;
  broadcast: boolean;
  outcome: StepOutcome;
  sender: string;
  to: string;
  payer: string;
  payerKind: 'faucet' | 'challenge' | 'targeted' | 'custom';
  valueWei: bigint;
  data: string;
  payerData: string;
  nonce: bigint;
  precomputedTxHash: string;
  broadcastHash?: string;
  preflight: PreflightResult;
  snapshotBefore: StateSnapshot;
  snapshotAfter?: StateSnapshot;
  forensics?: TxForensics;
  rpcError?: RedactedError;
  note?: string;
}

export interface RawLogLike {
  address: string;
  topics?: string[];
  data: string;
}

export function decodeSponsorLogs(logs: RawLogLike[] = []): DecodedSponsorLog[] {
  const decoded: DecodedSponsorLog[] = [];
  for (const log of logs) {
    const topic0 = (log.topics?.[0] || '').toLowerCase();
    if (topic0 === TOPIC_QUOTA_SPONSORED) {
      const sender = log.topics?.[1] ? ethers.getAddress('0x' + log.topics[1].slice(-40)) : null;
      const period = log.topics?.[2] ? BigInt(log.topics[2]) : null;
      const [txCount, upfrontReservedWei, remainingAllowanceWei] = abiCoder.decode(
        ['uint256', 'uint256', 'uint256'],
        log.data
      );
      decoded.push({
        kind: 'QUOTA_SPONSOR_LOG',
        payer: ethers.getAddress(log.address),
        sender,
        period,
        txCount: BigInt(txCount),
        upfrontReservedWei: BigInt(upfrontReservedWei),
        upfrontReservedPros: ethers.formatEther(upfrontReservedWei),
        remainingAllowanceWei: BigInt(remainingAllowanceWei),
        remainingAllowancePros: ethers.formatEther(remainingAllowanceWei),
      });
    } else if (topic0 === TOPIC_CHALLENGE_QUOTA_RESERVED.toLowerCase()) {
      const sender = log.topics?.[1] ? ethers.getAddress('0x' + log.topics[1].slice(-40)) : null;
      const nonce = log.topics?.[2] ? BigInt(log.topics[2]) : null;
      const [reservedWei, remainingWei] = abiCoder.decode(['uint256', 'uint256'], log.data);
      decoded.push({
        kind: 'CHALLENGE_QUOTA_RESERVED',
        payer: ethers.getAddress(log.address),
        sender,
        nonce,
        reservedWei: BigInt(reservedWei),
        reservedPros: ethers.formatEther(reservedWei),
        remainingWei: BigInt(remainingWei),
        remainingPros: ethers.formatEther(remainingWei),
      });
    } else if (topic0 === TOPIC_TARGETED_SPONSORED) {
      const sender = log.topics?.[1] ? ethers.getAddress('0x' + log.topics[1].slice(-40)) : null;
      const target = log.topics?.[2] ? ethers.getAddress('0x' + log.topics[2].slice(-40)) : null;
      const words =
        log.data && log.data.length >= 130 ? abiCoder.decode(['uint256', 'uint256'], log.data) : [];
      decoded.push({
        kind: 'TARGETED_SPONSOR_LOG',
        payer: ethers.getAddress(log.address),
        sender,
        target,
        mode: words[0] !== undefined ? BigInt(words[0]) : null,
        gasLimitLogged: words[1] !== undefined ? BigInt(words[1]) : null,
      });
    }
  }
  return decoded;
}

export async function readChallengeQuota(
  rpc: RpcClient,
  sponsorAddress: string,
  account: string,
  blockNumber: bigint | null = null
): Promise<ChallengeQuotaRead> {
  const tag = blockNumber !== null ? ethers.toQuantity(blockNumber) : 'latest';
  try {
    const [remainingRaw, grantedRaw] = await Promise.all([
      rpc.call<string>('eth_call', [
        { to: sponsorAddress, data: challengeIface.encodeFunctionData('remainingBudgetWei', [account]) },
        tag,
      ]),
      rpc.call<string>('eth_call', [
        { to: sponsorAddress, data: challengeIface.encodeFunctionData('granted', [account]) },
        tag,
      ]),
    ]);
    const [remainingWei] = challengeIface.decodeFunctionResult('remainingBudgetWei', remainingRaw);
    const [granted] = challengeIface.decodeFunctionResult('granted', grantedRaw);
    return {
      account: ethers.getAddress(account),
      blockTag: tag,
      remainingWei: BigInt(remainingWei),
      remainingPros: ethers.formatEther(remainingWei),
      granted: Boolean(granted),
    };
  } catch (err) {
    return {
      account: ethers.getAddress(account),
      blockTag: tag,
      error: redactError(err).message,
    };
  }
}

export async function readRegistryVault(
  rpc: RpcClient,
  config: GaslessLoopConfig,
  payerAddress: string
): Promise<RegistryVaultStatus | null> {
  if (!config.contracts.sponsorRegistry) return null;
  try {
    const [lockedRaw, withdrawRaw] = await Promise.all([
      rpc.call<string>('eth_call', [
        {
          to: config.contracts.sponsorRegistry,
          data: registryIface.encodeFunctionData('lockedBalanceOf', [payerAddress]),
        },
        'latest',
      ]),
      rpc.call<string>('eth_call', [
        {
          to: config.contracts.sponsorRegistry,
          data: registryIface.encodeFunctionData('withdrawalOf', [payerAddress]),
        },
        'latest',
      ]),
    ]);
    const lockedBalanceWei = BigInt(lockedRaw);
    const [pendingAmount, readyBlock] = registryIface.decodeFunctionResult('withdrawalOf', withdrawRaw);
    let maxGasPriceWei: bigint | null = null;
    try {
      const capRaw = await rpc.call<string>('eth_call', [
        {
          to: config.contracts.sponsorRegistry,
          data: registryIface.encodeFunctionData('maxGasPriceOf', [payerAddress]),
        },
        'latest',
      ]);
      maxGasPriceWei = BigInt(capRaw);
    } catch {
      // Optional on older registry deployments
    }
    const pendingWithdrawWei = BigInt(pendingAmount);
    return {
      lockedBalanceWei,
      lockedBalancePros: ethers.formatEther(lockedBalanceWei),
      maxGasPriceWei,
      maxGasPriceGwei: maxGasPriceWei !== null ? ethers.formatUnits(maxGasPriceWei, 'gwei') : null,
      pendingWithdrawWei,
      withdrawReadyBlock: BigInt(readyBlock),
      isExiting: pendingWithdrawWei > 0n,
    };
  } catch {
    return null;
  }
}

export async function captureStateSnapshot(
  rpc: RpcClient,
  config: GaslessLoopConfig,
  senderAddress: string,
  payerAddress: string | null = null,
  options: { target?: string } = {}
): Promise<StateSnapshot> {
  const [balanceHex, latestNonceHex, pendingNonceHex] = await Promise.all([
    rpc.call<string>('eth_getBalance', [senderAddress, 'latest']),
    rpc.call<string>('eth_getTransactionCount', [senderAddress, 'latest']),
    rpc.call<string>('eth_getTransactionCount', [senderAddress, 'pending']),
  ]);

  let blockNumber: bigint | null = null;
  try {
    blockNumber = BigInt(await rpc.call<string>('eth_blockNumber', []));
  } catch {
    // optional
  }

  const payer = payerAddress ? ethers.getAddress(payerAddress) : null;
  const payerKind = payer ? identifySponsorKind(config, payer) : null;

  const snap: StateSnapshot = {
    sender: ethers.getAddress(senderAddress),
    senderBalanceWei: BigInt(balanceHex),
    senderBalancePros: ethers.formatEther(balanceHex),
    latestNonce: BigInt(latestNonceHex),
    pendingNonce: BigInt(pendingNonceHex),
    isLikelyActivated: BigInt(latestNonceHex) > 0n || BigInt(balanceHex) > 0n,
    payer,
    payerKind,
    blockNumber,
    faucetAllowance: null,
    targetedTargetAllowed: null,
    challengeQuota: null,
    registryVault: payer ? await readRegistryVault(rpc, config, payer) : null,
  };

  if (payer && payerKind === 'faucet') {
    try {
      const [allowRaw, periodSecRaw] = await Promise.all([
        rpc.call<string>('eth_call', [
          { to: payer, data: faucetIface.encodeFunctionData('allowanceOf', [senderAddress]) },
          'latest',
        ]),
        rpc.call<string>('eth_call', [
          { to: payer, data: faucetIface.encodeFunctionData('periodSeconds', []) },
          'latest',
        ]),
      ]);
      const [remainingWei, periodId] = faucetIface.decodeFunctionResult('allowanceOf', allowRaw);
      const [periodSeconds] = faucetIface.decodeFunctionResult('periodSeconds', periodSecRaw);
      snap.faucetAllowance = {
        remainingWei: BigInt(remainingWei),
        remainingPros: ethers.formatEther(remainingWei),
        periodId: BigInt(periodId),
        periodSeconds: BigInt(periodSeconds),
      };
    } catch {
      // optional
    }
  }

  if (payer && payerKind === 'targeted' && options.target) {
    try {
      const raw = await rpc.call<string>('eth_call', [
        { to: payer, data: targetedIface.encodeFunctionData('sponsoredTarget', [options.target]) },
        'latest',
      ]);
      const [allowedAddr] = targetedIface.decodeFunctionResult('sponsoredTarget', raw);
      snap.targetedTargetAllowed = {
        target: ethers.getAddress(options.target),
        allowed: String(allowedAddr).toLowerCase() === options.target.toLowerCase(),
      };
    } catch {
      // optional
    }
  }

  if (payer && payerKind === 'challenge') {
    snap.challengeQuota = await readChallengeQuota(rpc, payer, senderAddress, blockNumber);
  }

  return snap;
}

/**
 * Sizes gasLimit using `ceil(estimate * 1.20)` per brief §5.
 * Passes ChallengeSponsor's per-tx gas cap when estimating so the sponsor does not reject
 * the node's default high estimation ceiling.
 */
export async function sizeSponsoredGas(
  rpc: RpcClient,
  config: GaslessLoopConfig,
  preview: {
    from: string;
    to: string;
    data?: string;
    value?: bigint;
    payer: string;
    payerData?: string;
  },
  explicitGasLimit: bigint | null = null
): Promise<GasPlan> {
  const [block, gasPriceHex] = await Promise.all([
    rpc.call<{ baseFeePerGas?: string } | null>('eth_getBlockByNumber', ['latest', false]),
    rpc.call<string>('eth_gasPrice', []),
  ]);

  const networkGasPrice = BigInt(gasPriceHex);
  const baseFeePerGas = block?.baseFeePerGas ? BigInt(block.baseFeePerGas) : networkGasPrice;
  const configuredMaxFee = ethers.parseUnits(String(config.gas.defaultMaxFeeGwei), 'gwei');
  const maxPriorityFeePerGas = ethers.parseUnits(String(config.gas.defaultTipGwei), 'gwei');
  const floorFee = networkGasPrice > baseFeePerGas + maxPriorityFeePerGas
    ? networkGasPrice
    : baseFeePerGas + maxPriorityFeePerGas;
  const maxFeePerGas = configuredMaxFee >= floorFee ? configuredMaxFee : floorFee;

  let estimateGasCeiling: bigint | null = null;
  if (identifySponsorKind(config, preview.payer) === 'challenge') {
    try {
      const rawCap = await rpc.call<string>('eth_call', [
        { to: preview.payer, data: challengeIface.encodeFunctionData('maxGasLimitPerTx') },
        'latest',
      ]);
      estimateGasCeiling = BigInt(challengeIface.decodeFunctionResult('maxGasLimitPerTx', rawCap)[0]);
    } catch {
      estimateGasCeiling = null;
    }
  }

  let estimatedGas: bigint | null = null;
  let estimationError: RedactedError | null = null;
  try {
    const estHex = await rpc.call<string>('eth_estimateGas', [
      {
        from: preview.from,
        to: preview.to,
        data: preview.data || '0x',
        value: ethers.toQuantity(preview.value ?? 0n),
        maxFeePerGas: ethers.toQuantity(maxFeePerGas),
        maxPriorityFeePerGas: ethers.toQuantity(maxPriorityFeePerGas),
        payer: preview.payer,
        payerData: preview.payerData || '0x',
        ...(estimateGasCeiling ? { gas: ethers.toQuantity(estimateGasCeiling) } : {}),
      },
      'latest',
    ]);
    estimatedGas = BigInt(estHex);
  } catch (err) {
    estimationError = redactError(err);
  }

  const bufferBps = BigInt(config.gas.estimateBufferBps || 12000);
  const recommendedGasLimit =
    estimatedGas !== null
      ? (estimatedGas * bufferBps + 9999n) / 10000n
      : BigInt(config.gas.fallbackGasLimit || '150000');

  if (explicitGasLimit !== null && (explicitGasLimit <= 0n || explicitGasLimit > MAX_UINT64)) {
    throw new Error(
      `Invalid explicitGasLimit: must be in [1, ${MAX_UINT64.toString()}], got ${explicitGasLimit.toString()}`
    );
  }

  const gasLimit = explicitGasLimit !== null ? explicitGasLimit : recommendedGasLimit;
  const upfrontReserveWei = gasLimit * maxFeePerGas;

  return {
    estimatedGas,
    estimationError,
    gasLimit,
    bufferPercent: Number(bufferBps - 10000n) / 100,
    maxFeePerGas,
    maxPriorityFeePerGas,
    baseFeePerGas,
    networkGasPrice,
    upfrontReserveWei,
    upfrontReservePros: ethers.formatEther(upfrontReserveWei),
  };
}

/**
 * Full sponsor preflight:
 * 1. Captures sender/sponsor snapshot (including quota/allowance & SponsorRegistry vault state).
 * 2. Sizes gasLimit (`ceil(estimate * 1.20)`).
 * 3. Checks vault exit / maxGasPrice cap.
 * 4. Runs ChallengeSponsor.checkPayment (if applicable) AND generic `eth_call` to `willPay(PaymentContext)`.
 */
export async function preflightSponsor(
  rpc: RpcClient,
  config: GaslessLoopConfig,
  params: {
    sender: string;
    payer: string;
    to: string;
    data?: string;
    value?: bigint;
    payerData?: string;
    explicitGasLimit?: bigint | null;
  }
): Promise<PreflightResult> {
  const sender = ethers.getAddress(params.sender);
  const payer = ethers.getAddress(params.payer);
  const to = ethers.getAddress(params.to);
  const data = params.data ?? '0x';
  const valueWei = params.value ?? 0n;
  const payerData = params.payerData ?? '0x';
  const payerKind = identifySponsorKind(config, payer);

  const snapshotBefore = await captureStateSnapshot(rpc, config, sender, payer, { target: to });
  const gasPlan = await sizeSponsoredGas(
    rpc,
    config,
    { from: sender, to, data, value: valueWei, payer, payerData },
    params.explicitGasLimit ?? null
  );

  const warnings: string[] = [];
  let approved = true;
  let reason = 'Approved by sponsor preflight.';
  let decisionCode = 'APPROVED';

  if (!snapshotBefore.isLikelyActivated) {
    approved = false;
    decisionCode = 'SENDER_NOT_ACTIVATED';
    reason = 'Sender account does not appear activated on-chain (nonce=0, balance=0). Activate once before 0x53.';
  }

  if (snapshotBefore.registryVault?.isExiting) {
    approved = false;
    decisionCode = 'SPONSOR_WITHDRAW_PENDING';
    reason = 'Sponsor vault has a pending exit in SponsorRegistry and cannot sponsor new transactions.';
  } else if (
    snapshotBefore.registryVault?.maxGasPriceWei !== null &&
    snapshotBefore.registryVault?.maxGasPriceWei !== undefined &&
    snapshotBefore.registryVault.maxGasPriceWei > 0n &&
    gasPlan.maxFeePerGas > snapshotBefore.registryVault.maxGasPriceWei
  ) {
    approved = false;
    decisionCode = 'SPONSOR_GASPRICE_TOO_HIGH';
    reason = `Tx maxFeePerGas (${ethers.formatUnits(gasPlan.maxFeePerGas, 'gwei')} gwei) exceeds sponsor vault cap (${snapshotBefore.registryVault.maxGasPriceGwei} gwei).`;
  }

  const ctx = buildPaymentContext(
    {
      chainId: BigInt(config.network.chainId),
      nonce: snapshotBefore.pendingNonce,
      maxPriorityFeePerGas: gasPlan.maxPriorityFeePerGas,
      maxFeePerGas: gasPlan.maxFeePerGas,
      gasLimit: gasPlan.gasLimit,
      to,
      value: valueWei,
      data,
      payer,
      payerData,
    },
    sender
  );

  let challengeCheck: PreflightResult['challengeCheck'] = null;
  if (payerKind === 'challenge') {
    try {
      const raw = await rpc.call<string>('eth_call', [
        { to: payer, data: challengeIface.encodeFunctionData('checkPayment', [ctx]) },
        'latest',
      ]);
      const [decIdx, reserveWei, remainingWei] = challengeIface.decodeFunctionResult('checkPayment', raw);
      const idx = Number(decIdx);
      const decision = CHALLENGE_DECISIONS[idx] ?? `Unknown(${idx})`;
      challengeCheck = {
        decision,
        approved: idx === 0,
        reserveWei: BigInt(reserveWei),
        remainingWei: BigInt(remainingWei),
      };
      if (approved && !challengeCheck.approved) {
        approved = false;
        decisionCode = decision === 'InsufficientBudget' ? 'QUOTA_EXHAUSTED' : `CHALLENGE_${decision.toUpperCase()}`;
        reason = `ChallengeSponsor.checkPayment declined: ${decision} (reserve=${ethers.formatEther(reserveWei)} PROS, remaining=${ethers.formatEther(remainingWei)} PROS).`;
      }
    } catch (err) {
      warnings.push(`ChallengeSponsor.checkPayment preview failed: ${redactError(err).message}`);
    }
  }

  if (payerKind === 'faucet' && snapshotBefore.faucetAllowance) {
    if (approved && snapshotBefore.faucetAllowance.remainingWei < gasPlan.upfrontReserveWei) {
      approved = false;
      decisionCode = 'QUOTA_EXHAUSTED';
      reason = `FaucetSponsor allowance (${snapshotBefore.faucetAllowance.remainingPros} PROS) is below upfront reserve (${gasPlan.upfrontReservePros} PROS).`;
    }
  }

  if (payerKind === 'targeted' && snapshotBefore.targetedTargetAllowed) {
    if (approved && !snapshotBefore.targetedTargetAllowed.allowed) {
      approved = false;
      decisionCode = 'TARGET_NOT_ALLOWLISTED';
      reason = `Target ${to} is not allowlisted on TargetedSponsor.`;
    }
  }

  let willPayReturnedTrue: boolean | null = null;
  try {
    const willPayData = encodeWillPayCalldata(ctx);
    const ret = await rpc.call<string>('eth_call', [{ from: sender, to: payer, data: willPayData }, 'latest']);
    willPayReturnedTrue = isCanonicalWillPayTrue(ret);
    if (approved && !willPayReturnedTrue) {
      approved = false;
      decisionCode = 'WILLPAY_DECLINED';
      reason = `ISponsor.willPay(ctx) eth_call returned non-true (${ret}). Broadcasting would waste sender gas & nonce.`;
    }
  } catch (err) {
    willPayReturnedTrue = false;
    if (approved) {
      approved = false;
      decisionCode = 'WILLPAY_REVERTED';
      reason = `ISponsor.willPay(ctx) eth_call reverted: ${redactError(err).message}`;
    }
  }

  if (gasPlan.estimationError) {
    warnings.push(
      `eth_estimateGas failed (using fallback gasLimit ${gasPlan.gasLimit.toString()}): ${gasPlan.estimationError.message}`
    );
  }

  return {
    approved,
    reason,
    decisionCode,
    payer,
    payerKind,
    sender,
    to,
    valueWei,
    data,
    payerData,
    nonce: snapshotBefore.pendingNonce,
    gasPlan,
    willPayReturnedTrue,
    challengeCheck,
    snapshotBefore,
    warnings,
  };
}

/**
 * Multi-layer fee attribution forensics (never relies on shared Vault balance deltas alone).
 * Combines: (1) 0x53 envelope fields, (2) per-tx Payer logs & quota reads, (3) receipt gasUsed * effectiveGasPrice & sender balance delta.
 */
export async function inspectTransactionForensics(
  rpc: RpcClient,
  config: GaslessLoopConfig,
  txHash: string,
  prePostSnapshots?: { before?: StateSnapshot; after?: StateSnapshot } | null
): Promise<TxForensics> {
  const [tx, receipt] = await Promise.all([
    rpc.call<{
      type?: string;
      gas?: string;
      gasPrice?: string;
      maxFeePerGas?: string;
      payer?: string;
    } | null>('eth_getTransactionByHash', [txHash]),
    rpc.call<{
      blockNumber: string;
      transactionIndex: string;
      gasUsed: string;
      effectiveGasPrice?: string;
      type?: string;
      status: string;
      from: string;
      to?: string | null;
      payer?: string;
      logs?: RawLogLike[];
    } | null>('eth_getTransactionReceipt', [txHash]),
  ]);

  const explorerUrl = `${config.network.explorerUrl}/tx/${txHash}`;
  if (!receipt) {
    return {
      found: false,
      txHash,
      explorerUrl,
      note: 'Transaction receipt not found (pending or dropped).',
    };
  }

  const blockNumber = BigInt(receipt.blockNumber);
  const gasUsed = BigInt(receipt.gasUsed);
  const effectiveGasPriceWei = BigInt(receipt.effectiveGasPrice || tx?.gasPrice || '0x0');
  const actualGasFeeWei = gasUsed * effectiveGasPriceWei;
  const gasLimit = tx?.gas ? BigInt(tx.gas) : null;
  const maxFeePerGas = tx?.maxFeePerGas ? BigInt(tx.maxFeePerGas) : effectiveGasPriceWei;
  const upfrontBudgetWei = gasLimit !== null ? gasLimit * maxFeePerGas : null;

  const txType = (receipt.type || tx?.type || '0x0').toLowerCase();
  const isSponsoredType = txType === '0x53';
  const statusRaw = Number(BigInt(receipt.status));
  const statusSuccess = statusRaw === 1;
  const payer = receipt.payer || tx?.payer || null;
  const sender = ethers.getAddress(receipt.from);

  let senderDeltaWei: bigint | null = null;
  let senderDeltaSource = 'unavailable';
  if (prePostSnapshots?.before && prePostSnapshots?.after) {
    senderDeltaWei = prePostSnapshots.after.senderBalanceWei - prePostSnapshots.before.senderBalanceWei;
    senderDeltaSource = 'pre_post_snapshot';
  } else if (blockNumber > 0n) {
    try {
      const [balBefore, balAfter] = await Promise.all([
        rpc.call<string>('eth_getBalance', [sender, ethers.toQuantity(blockNumber - 1n)]),
        rpc.call<string>('eth_getBalance', [sender, ethers.toQuantity(blockNumber)]),
      ]);
      senderDeltaWei = BigInt(balAfter) - BigInt(balBefore);
      senderDeltaSource = 'adjacent_block_state';
    } catch {
      senderDeltaSource = 'pruned_historical_state';
    }
  }

  const payerLogs = (receipt.logs || []).filter(
    (log) => payer && log.address.toLowerCase() === payer.toLowerCase()
  );
  const sponsorLogs = decodeSponsorLogs(payerLogs);

  let sponsorApproved: boolean | null = isSponsoredType && statusSuccess ? true : null;
  let sponsorDecisionSource: string | null = sponsorApproved ? 'successful_0x53_receipt' : null;

  if (isSponsoredType && !statusSuccess && payer) {
    try {
      const trace = await rpc.call<{ sponsorWillPay?: { to?: string; input?: string; error?: string; output?: string } }>(
        'debug_traceTransaction',
        [txHash, { tracer: 'callTracer' }]
      );
      const frame = trace?.sponsorWillPay;
      if (frame?.to?.toLowerCase() === payer.toLowerCase() && frame.input?.slice(0, 10) === '0x1e0cf379') {
        sponsorApproved = !frame.error && isCanonicalWillPayTrue(frame.output ?? '');
        sponsorDecisionSource = 'debug_trace';
      }
    } catch {
      // Public RPCs often disable debug_traceTransaction
    }

    if (sponsorApproved === null && sponsorLogs.some((l) => l.sender === sender)) {
      sponsorApproved = true;
      sponsorDecisionSource = 'payer_approval_log';
    }

    const qBefore = prePostSnapshots?.before?.challengeQuota?.remainingWei;
    const qAfter = prePostSnapshots?.after?.challengeQuota?.remainingWei;
    if (
      sponsorApproved === null &&
      identifySponsorKind(config, payer) === 'challenge' &&
      qBefore !== undefined &&
      qAfter !== undefined
    ) {
      const burnedAllGas = gasLimit !== null && gasUsed === gasLimit;
      if (qBefore === qAfter && !burnedAllGas) {
        sponsorApproved = false;
        sponsorDecisionSource = 'challenge_quota_unchanged_without_approval_log';
      }
    }

    if (sponsorApproved === null && senderDeltaWei !== null) {
      if (senderDeltaWei === -actualGasFeeWei && actualGasFeeWei > 0n) {
        sponsorApproved = false;
        sponsorDecisionSource = 'sender_charged_actual_gas_fee';
      } else if (senderDeltaWei === 0n && actualGasFeeWei > 0n) {
        sponsorApproved = true;
        sponsorDecisionSource = 'sender_zero_delta_on_0x53_revert';
      }
    }
  }

  let feeBearer = 'Unconfirmed';
  if (senderDeltaWei !== null) {
    if (senderDeltaWei === 0n) {
      feeBearer = payer ? `Payer (${ethers.getAddress(payer)}) via SponsorRegistry` : 'No sender charge observed';
    } else if (senderDeltaWei === -actualGasFeeWei) {
      feeBearer = `Sender (${sender})`;
    } else {
      feeBearer = `Mixed or unexplained sender delta (${ethers.formatEther(senderDeltaWei)} PROS)`;
    }
  } else if (!isSponsoredType) {
    feeBearer = `Sender (${sender})`;
  }

  let classification: FeeClassification;
  let protocolBehaviorNote: string;
  if (!isSponsoredType) {
    classification = statusSuccess ? 'SELF_PAID_STANDARD_TX' : 'SELF_PAID_REVERTED_TX';
    protocolBehaviorNote = 'Expected protocol behavior: standard non-0x53 transaction charges sender directly.';
  } else if (sponsorApproved === false) {
    classification = 'SPONSOR_DECLINED_AT_EXECUTION';
    protocolBehaviorNote =
      'Expected Atlantic v0.19.0 behavior: sponsor decline still includes tx with status 0x0, charges sender gas, and leaves sponsor quota untouched.';
  } else if (sponsorApproved && payer) {
    classification = statusSuccess ? 'SPONSORED_EXECUTION_SUCCESS' : 'SPONSORED_EXECUTION_REVERTED';
    protocolBehaviorNote = statusSuccess
      ? 'Expected protocol behavior: sender paid 0 PROS; payer settled gasUsed * effectiveGasPrice.'
      : 'Expected protocol behavior: willPay committed before target call, so target revert still burns quota and charges payer (sender delta = 0).';
  } else {
    classification = 'SPONSORED_FEE_ATTRIBUTION_UNRESOLVED';
    protocolBehaviorNote = 'Historical sender balance or sponsor logs unavailable to confirm bearer.';
  }

  return {
    found: true,
    txHash,
    explorerUrl,
    blockNumber,
    transactionIndex: Number(BigInt(receipt.transactionIndex)),
    type: txType,
    status: statusSuccess ? 'SUCCESS (0x1)' : 'REVERTED (0x0)',
    statusRaw,
    sender,
    to: receipt.to ? ethers.getAddress(receipt.to) : null,
    payer: payer ? ethers.getAddress(payer) : null,
    gasLimit,
    gasUsed,
    effectiveGasPriceWei,
    effectiveGasPriceGwei: ethers.formatUnits(effectiveGasPriceWei, 'gwei'),
    upfrontBudgetWei,
    upfrontBudgetPros: upfrontBudgetWei !== null ? ethers.formatEther(upfrontBudgetWei) : null,
    actualGasFeeWei,
    actualGasFeePros: ethers.formatEther(actualGasFeeWei),
    senderDeltaWei,
    senderDeltaPros: senderDeltaWei !== null ? ethers.formatEther(senderDeltaWei) : null,
    senderDeltaSource,
    feeBearer,
    classification,
    sponsorApproved,
    sponsorDecisionSource,
    sponsorLogs,
    protocolBehaviorNote,
  };
}

async function pollReceipt(rpc: RpcClient, txHash: string, timeoutSeconds: number): Promise<unknown | null> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    const receipt = await rpc.call('eth_getTransactionReceipt', [txHash]);
    if (receipt) return receipt;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

/**
 * Preflights, signs, optionally broadcasts, and produces full multi-layer fee attribution
 * for one type 0x53 sponsored transaction.
 * Defaults to DRY-RUN preview unless `broadcast: true`.
 */
export async function submitSponsoredTransaction(
  rpc: RpcClient,
  config: GaslessLoopConfig,
  wallet: ethers.Wallet,
  params: {
    label: string;
    payer: string;
    to: string;
    data?: string;
    value?: bigint;
    payerData?: string;
    explicitGasLimit?: bigint | null;
    skipPendingCheck?: boolean;
  },
  options: { broadcast?: boolean } = {}
): Promise<SponsoredStepResult> {
  const broadcast = Boolean(options.broadcast);
  if (broadcast && !params.skipPendingCheck) {
    const pending = await rpc.checkPendingCap(wallet.address);
    if (pending.atCap) {
      throw new Error(
        `Sender ${wallet.address} reached public RPC pending cap (${pending.inFlightCount}/${pending.cap}). Wait for confirmations.`
      );
    }
  }

  const preflight = await preflightSponsor(rpc, config, {
    sender: wallet.address,
    payer: params.payer,
    to: params.to,
    data: params.data,
    value: params.value,
    payerData: params.payerData,
    explicitGasLimit: params.explicitGasLimit,
  });

  const txInput: SponsoredTxInput = {
    chainId: BigInt(config.network.chainId),
    nonce: preflight.nonce,
    maxPriorityFeePerGas: preflight.gasPlan.maxPriorityFeePerGas,
    maxFeePerGas: preflight.gasPlan.maxFeePerGas,
    gasLimit: preflight.gasPlan.gasLimit,
    to: preflight.to,
    value: preflight.valueWei,
    data: preflight.data,
    payer: preflight.payer,
    payerData: preflight.payerData,
    accessList: [],
  };

  const signed = signSponsoredTransaction(wallet, txInput);

  const baseStep: SponsoredStepResult = {
    label: params.label,
    chainId: config.network.chainId,
    broadcast,
    outcome: 'PREVIEW_ONLY',
    sender: wallet.address,
    to: preflight.to,
    payer: preflight.payer,
    payerKind: preflight.payerKind,
    valueWei: preflight.valueWei,
    data: preflight.data,
    payerData: preflight.payerData,
    nonce: preflight.nonce,
    precomputedTxHash: signed.hash,
    preflight,
    snapshotBefore: preflight.snapshotBefore,
  };

  if (!broadcast) {
    baseStep.note = 'Dry-run preview only (no transaction sent). Pass --broadcast to submit on Pharos Atlantic.';
    return baseStep;
  }

  try {
    baseStep.broadcastHash = await rpc.call<string>('eth_sendRawTransaction', [signed.raw]);
  } catch (err) {
    baseStep.outcome = 'REJECTED_BEFORE_INCLUSION';
    baseStep.rpcError = redactError(err, [signed.hash]);
    baseStep.snapshotAfter = await captureStateSnapshot(rpc, config, wallet.address, preflight.payer, {
      target: preflight.to,
    });
    return baseStep;
  }

  const receipt = await pollReceipt(rpc, signed.hash, config.gas.receiptTimeoutSeconds);
  baseStep.snapshotAfter = await captureStateSnapshot(rpc, config, wallet.address, preflight.payer, {
    target: preflight.to,
  });

  if (!receipt) {
    baseStep.outcome = 'INCONCLUSIVE_TIMEOUT';
    baseStep.note = `Receipt not confirmed within ${config.gas.receiptTimeoutSeconds}s. Inspect ${signed.hash} before retrying.`;
    return baseStep;
  }

  baseStep.outcome = 'INCLUDED';
  baseStep.forensics = await inspectTransactionForensics(rpc, config, signed.hash, {
    before: preflight.snapshotBefore,
    after: baseStep.snapshotAfter,
  });
  return baseStep;
}
