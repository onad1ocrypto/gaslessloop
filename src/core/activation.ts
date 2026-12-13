import { ethers } from 'ethers';
import type { GaslessLoopConfig } from './config.js';
import type { RpcClient } from './rpc.js';

export interface ActivationStatus {
  address: string;
  existsOnChain: boolean;
  isExistSource: 'eth_getProof' | 'nonce_or_balance_fallback';
  latestNonce: bigint;
  balanceWei: bigint;
  balancePros: string;
  activated: boolean;
  hasNonceHistory: boolean;
  estimatedActivationFeeWei: bigint;
  estimatedActivationFeePros: string;
  canSelfActivate: boolean;
  guidance: string;
}

export interface ActivationResult {
  status: 'ALREADY_ACTIVATED' | 'INSUFFICIENT_FUNDS' | 'ACTIVATION_PREVIEW' | 'ACTIVATED_OK' | 'ACTIVATION_FAILED';
  address: string;
  broadcast: boolean;
  checkBefore: ActivationStatus;
  txHash?: string;
  explorerUrl?: string;
  nonceAfter?: bigint;
  balanceAfterPros?: string;
  note: string;
}

interface EthProofLike {
  isExist?: boolean;
  balance?: string;
  nonce?: string;
  accountProof?: string[];
  codeHash?: string;
}

/**
 * Checks whether an account exists on-chain on Pharos Atlantic.
 * Uses `eth_getProof` (`isExist` / non-empty proof) together with `eth_getTransactionCount`
 * and `eth_getBalance`. Never-broadcast accounts return `INVALID_ACCOUNT_ADDRESS` on 0x53.
 */
export async function checkActivation(
  rpc: RpcClient,
  config: GaslessLoopConfig,
  address: string
): Promise<ActivationStatus> {
  const checksummed = ethers.getAddress(address);
  const [nonceHex, balanceHex, gasPriceHex] = await Promise.all([
    rpc.call<string>('eth_getTransactionCount', [checksummed, 'latest']),
    rpc.call<string>('eth_getBalance', [checksummed, 'latest']),
    rpc.call<string>('eth_gasPrice', []),
  ]);

  const latestNonce = BigInt(nonceHex);
  const balanceWei = BigInt(balanceHex);
  const gasPrice = BigInt(gasPriceHex);
  const activationGasLimit = BigInt(config.gas.activationGasLimit || '21000');
  const estimatedActivationFeeWei = activationGasLimit * gasPrice;

  let existsOnChain = latestNonce > 0n || balanceWei > 0n;
  let isExistSource: ActivationStatus['isExistSource'] = 'nonce_or_balance_fallback';

  try {
    const proof = await rpc.call<EthProofLike | null>('eth_getProof', [checksummed, [], 'latest']);
    if (proof && typeof proof === 'object') {
      if (typeof proof.isExist === 'boolean') {
        existsOnChain = proof.isExist;
        isExistSource = 'eth_getProof';
      } else if (proof.nonce !== undefined || proof.balance !== undefined) {
        const proofNonce = BigInt(proof.nonce || '0x0');
        const proofBalance = BigInt(proof.balance || '0x0');
        existsOnChain = proofNonce > 0n || proofBalance > 0n || latestNonce > 0n || balanceWei > 0n;
        isExistSource = 'eth_getProof';
      }
    }
  } catch {
    // Some RPC providers disable eth_getProof; fallback to nonce/balance check.
  }

  const hasNonceHistory = latestNonce > 0n;
  // On Atlantic v0.19.0 receiving funds activates the account, and a 1-time self-transfer
  // guarantees nonce > 0 and full account materialization.
  const activated = existsOnChain;
  const canSelfActivate = balanceWei >= estimatedActivationFeeWei;

  let guidance: string;
  if (activated && hasNonceHistory) {
    guidance = 'Account is activated (exists on-chain with nonce > 0). Ready for 0x53 gasless transactions.';
  } else if (activated && !hasNonceHistory) {
    guidance =
      'Account exists on-chain (funded at nonce 0). Ready for 0x53 sponsorship, or run activate --broadcast to record nonce 0->1.';
  } else if (canSelfActivate) {
    guidance = `Account not yet activated. Run one-time self-activation (~${ethers.formatEther(estimatedActivationFeeWei)} PROS).`;
  } else {
    guidance = `Account has ${ethers.formatEther(balanceWei)} PROS and does not exist on-chain yet. Fund once (>= ${ethers.formatEther(estimatedActivationFeeWei)} PROS) to activate.`;
  }

  return {
    address: checksummed,
    existsOnChain,
    isExistSource,
    latestNonce,
    balanceWei,
    balancePros: ethers.formatEther(balanceWei),
    activated,
    hasNonceHistory,
    estimatedActivationFeeWei,
    estimatedActivationFeePros: ethers.formatEther(estimatedActivationFeeWei),
    canSelfActivate,
    guidance,
  };
}

async function pollReceipt(rpc: RpcClient, txHash: string, timeoutSeconds: number): Promise<{ status: string } | null> {
  const deadline = Date.now() + timeoutSeconds * 1000;
  while (Date.now() < deadline) {
    const receipt = await rpc.call<{ status: string } | null>('eth_getTransactionReceipt', [txHash]);
    if (receipt) return receipt;
    await new Promise((r) => setTimeout(r, 2000));
  }
  return null;
}

/**
 * One-time activation ("Activate once, run gasless after").
 * Skips automatically if the account already has nonce > 0.
 * Defaults to DRY-RUN preview unless `broadcast: true`.
 */
export async function activateOnce(
  rpc: RpcClient,
  config: GaslessLoopConfig,
  wallet: ethers.Wallet,
  options: { broadcast?: boolean; forceNonceBump?: boolean } = {}
): Promise<ActivationResult> {
  const broadcast = Boolean(options.broadcast);
  const checkBefore = await checkActivation(rpc, config, wallet.address);

  if (checkBefore.hasNonceHistory || (checkBefore.activated && !options.forceNonceBump)) {
    return {
      status: 'ALREADY_ACTIVATED',
      address: wallet.address,
      broadcast: false,
      checkBefore,
      note: checkBefore.guidance,
    };
  }

  if (!checkBefore.canSelfActivate) {
    return {
      status: 'INSUFFICIENT_FUNDS',
      address: wallet.address,
      broadcast: false,
      checkBefore,
      note: checkBefore.guidance,
    };
  }

  if (!broadcast) {
    return {
      status: 'ACTIVATION_PREVIEW',
      address: wallet.address,
      broadcast: false,
      checkBefore,
      note: `Dry-run preview: 1-time 0-value self-transfer costs ~${checkBefore.estimatedActivationFeePros} PROS. Pass --broadcast to execute.`,
    };
  }

  if (!rpc.provider) {
    throw new Error('Cannot broadcast activation without a live JsonRpcProvider.');
  }

  const gasPrice = BigInt(await rpc.call<string>('eth_gasPrice', []));
  const gasLimit = BigInt(config.gas.activationGasLimit || '21000');
  const connected = wallet.connect(rpc.provider);
  const txResp = await connected.sendTransaction({
    to: wallet.address,
    value: 0n,
    gasLimit,
    maxFeePerGas: gasPrice,
    maxPriorityFeePerGas: 0n,
  });

  const receipt = await pollReceipt(rpc, txResp.hash, config.gas.receiptTimeoutSeconds);
  const checkAfter = await checkActivation(rpc, config, wallet.address);
  const ok = receipt !== null && BigInt(receipt.status) === 1n;

  return {
    status: ok ? 'ACTIVATED_OK' : 'ACTIVATION_FAILED',
    address: wallet.address,
    broadcast: true,
    checkBefore,
    txHash: txResp.hash,
    explorerUrl: `${config.network.explorerUrl}/tx/${txResp.hash}`,
    nonceAfter: checkAfter.latestNonce,
    balanceAfterPros: checkAfter.balancePros,
    note: ok
      ? 'Account activated on-chain. Subsequent calls can run gasless via 0x53.'
      : 'Activation transaction did not confirm with status 0x1; inspect txHash before retrying.',
  };
}
