import { existsSync, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export type AccountSlot = 'WARMUP' | 'A' | 'B' | 'C';

export interface NetworkConfig {
  name: string;
  version: string;
  chainId: number;
  nativeSymbol: string;
  defaultRpcUrl: string;
  explorerUrl: string;
  publicRpcLimits: {
    maxRequestsPer5Min: number;
    maxPendingTxPerAccount: number;
    minRequestIntervalMs: number;
  };
}

export interface ContractsConfig {
  faucetSponsor: string;
  challengeSponsor: string;
  targetedSponsor: string;
  referenceApp: string;
  sponsorRegistry: string;
}

export interface GasConfig {
  estimateBufferBps: number;
  fallbackGasLimit: string;
  activationGasLimit: string;
  defaultMaxFeeGwei: string;
  defaultTipGwei: string;
  receiptTimeoutSeconds: number;
}

export interface GaslessLoopConfig {
  network: NetworkConfig;
  contracts: ContractsConfig;
  gas: GasConfig;
  rpcUrl: string;
  isDefaultPublicRpc: boolean;
  rpcThrottleMs: number;
}

export interface LoadedWallet {
  slot: AccountSlot;
  envKeyName: string;
  wallet: ethers.Wallet;
}

export interface ConfiguredAccountSummary {
  slot: AccountSlot;
  address: string;
}

/**
 * Minimal zero-dependency .env parser. Existing process.env values win.
 * Also supports loading a sibling starter-kit/.env if the local .env does not exist yet
 * so builders never have to duplicate private keys across folders.
 */
export function loadDotEnv(explicitPath?: string): string | null {
  const candidates = explicitPath
    ? [explicitPath]
    : [
        process.env.GASLESSLOOP_ENV_PATH,
        path.join(PROJECT_ROOT, '.env'),
        path.resolve(PROJECT_ROOT, '..', '.env'),
        path.resolve(PROJECT_ROOT, '..', 'starter-kit', '.env'),
      ].filter((p): p is string => Boolean(p));

  let loadedFrom: string | null = null;
  for (const envPath of candidates) {
    if (!existsSync(envPath)) continue;
    const lines = readFileSync(envPath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (process.env[key] === undefined && val !== '') {
        process.env[key] = val;
      }
    }
    if (!loadedFrom) loadedFrom = envPath;
  }
  return loadedFrom;
}

export async function loadConfig(configPath = path.join(PROJECT_ROOT, 'config', 'atlantic.json')): Promise<GaslessLoopConfig> {
  loadDotEnv();
  const base = JSON.parse(await readFile(configPath, 'utf8')) as {
    network: NetworkConfig;
    contracts: ContractsConfig;
    gas: GasConfig;
  };

  const rpcUrl = (process.env.PHAROS_RPC_URL || base.network.defaultRpcUrl).trim();
  const isDefaultPublicRpc = rpcUrl.includes('atlantic.dplabs-internal.com');
  const envThrottle = process.env.GASLESSLOOP_RPC_THROTTLE_MS;
  const rpcThrottleMs =
    envThrottle !== undefined && envThrottle !== ''
      ? Math.max(0, Number(envThrottle))
      : isDefaultPublicRpc
        ? base.network.publicRpcLimits.minRequestIntervalMs
        : 0;

  const contracts: ContractsConfig = {
    faucetSponsor: (process.env.PHAROS_FAUCET_SPONSOR || base.contracts.faucetSponsor).trim(),
    challengeSponsor: (process.env.PHAROS_CHALLENGE_SPONSOR || base.contracts.challengeSponsor).trim(),
    targetedSponsor: (process.env.PHAROS_TARGETED_SPONSOR || base.contracts.targetedSponsor).trim(),
    referenceApp: (process.env.PHAROS_REFERENCE_APP || base.contracts.referenceApp).trim(),
    sponsorRegistry: (process.env.PHAROS_SPONSOR_REGISTRY || base.contracts.sponsorRegistry).trim(),
  };

  return {
    network: base.network,
    contracts,
    gas: base.gas,
    rpcUrl,
    isDefaultPublicRpc,
    rpcThrottleMs,
  };
}

export function normalizeSlot(slotName = 'warmup'): AccountSlot {
  const normalized = String(slotName).trim().toUpperCase();
  if (normalized === 'WARMUP' || normalized === 'A' || normalized === 'B' || normalized === 'C') {
    return normalized;
  }
  throw new Error(`Unknown account slot "${slotName}". Expected warmup, A, B, or C.`);
}

/**
 * Safety guard required by challenge operational rules:
 * Account B is reserved exclusively for the clean control sponsored transaction.
 */
export function assertNotControlAccountB(slotName: string, actionDescription: string): void {
  const slot = normalizeSlot(slotName);
  if (slot === 'B') {
    throw new Error(
      `HARD BLOCK: Refusing to run "${actionDescription}" on control Account B. ` +
        'Account B is reserved strictly for clean successful control transactions.'
    );
  }
}

export function loadAccountWallet(slotName = 'warmup'): LoadedWallet {
  loadDotEnv();
  const slot = normalizeSlot(slotName);
  const envKeyName = `PRIVATE_KEY_${slot}`;
  const raw = (process.env[envKeyName] || '').trim();
  if (!raw) {
    throw new Error(
      `${envKeyName} is not configured. Copy .env.example to .env and populate ${envKeyName} locally (never commit .env).`
    );
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
    throw new Error(`${envKeyName} must be a 32-byte hex private key.`);
  }
  const hexKey = raw.startsWith('0x') ? raw : `0x${raw}`;
  return {
    slot,
    envKeyName,
    wallet: new ethers.Wallet(hexKey),
  };
}

export function listConfiguredAccounts(): ConfiguredAccountSummary[] {
  loadDotEnv();
  const out: ConfiguredAccountSummary[] = [];
  for (const slot of ['WARMUP', 'A', 'B', 'C'] as const) {
    const raw = (process.env[`PRIVATE_KEY_${slot}`] || '').trim();
    if (/^(0x)?[0-9a-fA-F]{64}$/.test(raw)) {
      const w = new ethers.Wallet(raw.startsWith('0x') ? raw : `0x${raw}`);
      out.push({ slot, address: w.address });
    }
  }
  return out;
}

export function resolveSponsorAddress(config: GaslessLoopConfig, sponsorArg = 'faucet'): string {
  const lower = sponsorArg.trim().toLowerCase();
  if (lower === 'faucet') return ethers.getAddress(config.contracts.faucetSponsor);
  if (lower === 'challenge') return ethers.getAddress(config.contracts.challengeSponsor);
  if (lower === 'targeted') return ethers.getAddress(config.contracts.targetedSponsor);
  return ethers.getAddress(sponsorArg);
}

export function identifySponsorKind(
  config: GaslessLoopConfig,
  payerAddress: string
): 'faucet' | 'challenge' | 'targeted' | 'custom' {
  const norm = payerAddress.toLowerCase();
  if (config.contracts.faucetSponsor && norm === config.contracts.faucetSponsor.toLowerCase()) return 'faucet';
  if (config.contracts.challengeSponsor && norm === config.contracts.challengeSponsor.toLowerCase()) return 'challenge';
  if (config.contracts.targetedSponsor && norm === config.contracts.targetedSponsor.toLowerCase()) return 'targeted';
  return 'custom';
}

export interface RedactedError {
  code: string | number;
  message: string;
}

export function redactError(err: unknown, allowedHashes: string[] = []): RedactedError {
  const allow = new Set(allowedHashes.map((h) => h.toLowerCase()));
  const e = err as { error?: { message?: string; code?: string | number }; shortMessage?: string; message?: string; code?: string | number };
  const rawMsg = String(e?.error?.message || e?.shortMessage || e?.message || err);
  const scrubbed = rawMsg.replace(/(?:0x)?[0-9a-fA-F]{64,}/g, (match) => {
    const norm = match.startsWith('0x') ? match.toLowerCase() : `0x${match.toLowerCase()}`;
    return allow.has(norm) ? match : '[REDACTED_HEX]';
  });
  return {
    code: e?.error?.code ?? e?.code ?? 'RPC_OR_EXEC_ERROR',
    message: scrubbed.slice(0, 600),
  };
}

export function toJson(value: unknown, pretty = true): string {
  return JSON.stringify(
    value,
    (_, v) => (typeof v === 'bigint' ? v.toString() : v),
    pretty ? 2 : 0
  );
}
