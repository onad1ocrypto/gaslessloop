import { ethers } from 'ethers';
import type { GaslessLoopConfig } from './config.js';

export interface PendingCapStatus {
  latestNonce: bigint;
  pendingNonce: bigint;
  inFlightCount: bigint;
  cap: bigint;
  nearCap: boolean;
  atCap: boolean;
}

export interface RpcClient {
  call<T = unknown>(method: string, params?: unknown[]): Promise<T>;
  checkPendingCap(address: string): Promise<PendingCapStatus>;
  getCallCount(): number;
  provider?: ethers.JsonRpcProvider;
  destroy(): void;
}

/**
 * Rate-limit-aware JSON-RPC client for Pharos Atlantic (Chain ID 688689).
 * Public RPC enforces 500 req / 5 min (~600ms avg) and 64 max pending tx / sender;
 * we serialize spacing at `rpcThrottleMs` (default 650ms) on the public endpoint.
 */
export function createAtlanticRpc(config: GaslessLoopConfig): RpcClient {
  const req = new ethers.FetchRequest(config.rpcUrl);
  req.timeout = 15_000;
  req.setHeader('User-Agent', 'GaslessLoop/0.1.0');

  const chainId = config.network.chainId;
  const provider = new ethers.JsonRpcProvider(req, chainId, {
    staticNetwork: ethers.Network.from(chainId),
    batchMaxCount: 1,
  });

  let networkCheck: Promise<string> | null = null;
  let callCount = 0;
  let lastRequestAt = 0;
  let throttleQueue: Promise<void> = Promise.resolve();

  const waitThrottleSlot = async (): Promise<void> => {
    if (config.rpcThrottleMs <= 0) return;
    const myTurn = throttleQueue.then(async () => {
      const now = Date.now();
      const waitMs = Math.max(0, lastRequestAt + config.rpcThrottleMs - now);
      if (waitMs > 0) {
        await new Promise((r) => setTimeout(r, waitMs));
      }
      lastRequestAt = Date.now();
    });
    throttleQueue = myTurn.catch(() => undefined);
    await myTurn;
  };

  const sendRaw = async <T = unknown>(method: string, params: unknown[] = []): Promise<T> => {
    await waitThrottleSlot();
    callCount += 1;
    if (config.isDefaultPublicRpc && callCount === 400) {
      console.warn(
        '[GaslessLoop RPC] Approaching public RPC 500 req / 5 min limit. Set PHAROS_RPC_URL to a dedicated endpoint for heavy runs.'
      );
    }
    return (await provider.send(method, params)) as T;
  };

  const call = async <T = unknown>(method: string, params: unknown[] = []): Promise<T> => {
    if (!networkCheck) {
      networkCheck = sendRaw<string>('eth_chainId', []).then((actual) => {
        if (BigInt(actual) !== BigInt(chainId)) {
          throw new Error(
            `RPC chain ID mismatch: expected ${chainId} (Pharos Atlantic), got ${BigInt(actual).toString()}.`
          );
        }
        return actual;
      });
    }
    const verifiedChain = await networkCheck;
    if (method === 'eth_chainId') {
      return verifiedChain as unknown as T;
    }
    return sendRaw<T>(method, params);
  };

  const checkPendingCap = async (address: string): Promise<PendingCapStatus> => {
    const latestHex = await call<string>('eth_getTransactionCount', [address, 'latest']);
    const pendingHex = await call<string>('eth_getTransactionCount', [address, 'pending']);
    const latestNonce = BigInt(latestHex);
    const pendingNonce = BigInt(pendingHex);
    const inFlightCount = pendingNonce >= latestNonce ? pendingNonce - latestNonce : 0n;
    const cap = BigInt(config.network.publicRpcLimits.maxPendingTxPerAccount);
    return {
      latestNonce,
      pendingNonce,
      inFlightCount,
      cap,
      nearCap: inFlightCount >= cap - 4n,
      atCap: inFlightCount >= cap,
    };
  };

  return {
    provider,
    call,
    checkPendingCap,
    getCallCount: () => callCount,
    destroy: () => provider.destroy(),
  };
}
