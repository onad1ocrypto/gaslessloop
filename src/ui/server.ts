import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ethers } from 'ethers';
import {
  assertNotControlAccountB,
  listConfiguredAccounts,
  loadAccountWallet,
  loadConfig,
  normalizeSlot,
  redactError,
  resolveSponsorAddress,
  toJson,
  type AccountSlot,
  type GaslessLoopConfig,
} from '../core/config.js';
import { createAtlanticRpc, type RpcClient } from '../core/rpc.js';
import { referenceAppIface, TOPIC_CHALLENGE_QUOTA_RESERVED } from '../core/sponsor.js';
import { GaslessSession, type FallbackStrategy } from '../core/session.js';
import { WILLPAY_SELECTOR } from '../core/tx53.js';

const UI_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), 'public');
const PORT = Number(process.env.GASLESSLOOP_UI_PORT || 5173);
const HOST = '127.0.0.1';
const ALLOW_LIVE_BROADCAST = process.env.GASLESSLOOP_UI_ALLOW_BROADCAST === '1';

const RUN_SUCCESS_DATA = referenceAppIface.encodeFunctionData('run', [1n]);
const RUN_REVERT_DATA = referenceAppIface.encodeFunctionData('run', [0n]);

interface SimController {
  rpc: RpcClient;
  setActivated: (v: boolean) => void;
  setQuotaWei: (wei: bigint) => void;
  getQuotaWei: () => bigint;
  reset: () => void;
}

/**
 * Richer in-memory Pharos Atlantic simulator for safe offline UI preview:
 * accurately reproduces run(1) success (sponsor pays, sender delta 0),
 * run(0) revert (status 0x0, quota STILL burned, sponsor pays, sender delta 0),
 * quota exhaustion (preflight catches before sender gas burn), fallback strategies,
 * and quota top-up recovery.
 */
function createUiSimulator(config: GaslessLoopConfig, senderAddress: string, payerAddress: string): SimController {
  let activated = false;
  let nonce = 0n;
  let senderBalanceWei = ethers.parseEther('0.02');
  let quotaWei = ethers.parseEther('0.0024');
  let blockNumber = 34_500_100n;
  const gasPriceWei = 10_000_000_000n; // 10 gwei
  const receipts = new Map<string, Record<string, unknown>>();
  const txs = new Map<string, Record<string, unknown>>();

  const reset = (): void => {
    activated = false;
    nonce = 0n;
    senderBalanceWei = ethers.parseEther('0.02');
    quotaWei = ethers.parseEther('0.0024');
    blockNumber = 34_500_100n;
    receipts.clear();
    txs.clear();
  };

  const rpc: RpcClient = {
    async call<T = unknown>(method: string, params: unknown[] = []): Promise<T> {
      if (method === 'eth_chainId') return ethers.toQuantity(config.network.chainId) as T;
      if (method === 'eth_blockNumber') return ethers.toQuantity(blockNumber) as T;
      if (method === 'eth_gasPrice') return ethers.toQuantity(gasPriceWei) as T;
      if (method === 'eth_getBlockByNumber') {
        return { number: ethers.toQuantity(blockNumber), baseFeePerGas: ethers.toQuantity(gasPriceWei) } as T;
      }
      if (method === 'eth_getBalance') return ethers.toQuantity(senderBalanceWei) as T;
      if (method === 'eth_getTransactionCount') return ethers.toQuantity(nonce) as T;
      if (method === 'eth_getProof') {
        return {
          isExist: activated,
          nonce: ethers.toQuantity(nonce),
          balance: ethers.toQuantity(senderBalanceWei),
        } as T;
      }
      if (method === 'eth_estimateGas') {
        const txObj = (params[0] || {}) as { data?: string };
        if (String(txObj.data || '').toLowerCase() === RUN_REVERT_DATA.toLowerCase()) {
          throw new Error('execution reverted: ReferenceApp.run(0) requires input > 0');
        }
        return ethers.toQuantity(55_000n) as T;
      }
      if (method === 'eth_call') {
        const callObj = (params[0] || {}) as { to?: string; data?: string };
        const to = (callObj.to || '').toLowerCase();
        const data = (callObj.data || '0x').toLowerCase();

        if (to === config.contracts.sponsorRegistry.toLowerCase()) {
          if (data.startsWith(ethers.id('lockedBalanceOf(address)').slice(0, 10))) {
            return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [ethers.parseEther('410')]) as T;
          }
          if (data.startsWith(ethers.id('maxGasPriceOf(address)').slice(0, 10))) {
            return ethers.AbiCoder.defaultAbiCoder().encode(['uint256'], [20_000_000_000n]) as T;
          }
          if (data.startsWith(ethers.id('withdrawalOf(address)').slice(0, 10))) {
            return ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [0n, 0n]) as T;
          }
        }

        if (to === config.contracts.challengeSponsor.toLowerCase()) {
          const iface = new ethers.Interface([
            'function remainingBudgetWei(address) view returns (uint256)',
            'function granted(address) view returns (bool)',
            'function maxGasLimitPerTx() view returns (uint64)',
            'function checkPayment((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 effectivePriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) view returns (uint8, uint256, uint256)',
          ]);
          if (data.startsWith(iface.getFunction('remainingBudgetWei')!.selector)) {
            return iface.encodeFunctionResult('remainingBudgetWei', [quotaWei]) as T;
          }
          if (data.startsWith(iface.getFunction('granted')!.selector)) {
            return iface.encodeFunctionResult('granted', [true]) as T;
          }
          if (data.startsWith(iface.getFunction('maxGasLimitPerTx')!.selector)) {
            return iface.encodeFunctionResult('maxGasLimitPerTx', [300_000n]) as T;
          }
          if (data.startsWith(iface.getFunction('checkPayment')!.selector)) {
            const [ctx] = iface.decodeFunctionData('checkPayment', data);
            const reserve = BigInt(ctx.gasLimit) * BigInt(ctx.maxFeePerGas);
            const ok = quotaWei >= reserve;
            return iface.encodeFunctionResult('checkPayment', [ok ? 0 : 9, reserve, quotaWei]) as T;
          }
        }

        if (data.startsWith(WILLPAY_SELECTOR)) {
          // Decode gasLimit from PaymentContext tuple if possible; fallback 66_000
          const iface = new ethers.Interface([
            'function willPay((uint256 chainId, address sender, uint64 nonce, uint64 gasLimit, uint256 maxFeePerGas, uint256 maxPriorityFeePerGas, (address to, uint256 value, bytes data)[] calls, bytes payerData) ctx) returns (bool)',
          ]);
          let reserve = 66_000n * gasPriceWei;
          try {
            const [ctx] = iface.decodeFunctionData('willPay', data);
            reserve = BigInt(ctx.gasLimit) * BigInt(ctx.maxFeePerGas);
          } catch {
            // use default
          }
          const ok = activated && quotaWei >= reserve;
          return (ok ? '0x' + '0'.repeat(63) + '1' : '0x' + '0'.repeat(64)) as T;
        }
        return ('0x' + '0'.repeat(64)) as T;
      }

      if (method === 'eth_sendRawTransaction') {
        const raw = String(params[0]);
        const hash = ethers.keccak256(raw);
        const isRevertTarget = raw.toLowerCase().includes(RUN_REVERT_DATA.slice(2).toLowerCase());
        const gasLimit = isRevertTarget ? 150_000n : 66_000n;
        const reserve = gasLimit * gasPriceWei;
        const gasUsed = isRevertTarget ? 34_233n : 34_266n;
        blockNumber += 1n;

        const approved = quotaWei >= reserve;
        if (approved) {
          // Quota is STILL burned even when target reverts!
          quotaWei -= reserve;
        } else {
          senderBalanceWei -= gasUsed * gasPriceWei;
        }
        nonce += 1n;

        const statusHex = approved && !isRevertTarget ? '0x1' : '0x0';
        txs.set(hash, {
          hash,
          type: '0x53',
          gas: ethers.toQuantity(gasLimit),
          maxFeePerGas: ethers.toQuantity(gasPriceWei),
          payer: payerAddress,
        });
        receipts.set(hash, {
          transactionHash: hash,
          blockNumber: ethers.toQuantity(blockNumber),
          transactionIndex: '0x0',
          type: '0x53',
          status: statusHex,
          from: senderAddress,
          to: config.contracts.referenceApp,
          payer: payerAddress,
          gasUsed: ethers.toQuantity(gasUsed),
          effectiveGasPrice: ethers.toQuantity(gasPriceWei),
          logs: approved
            ? [
                {
                  address: payerAddress,
                  topics: [
                    TOPIC_CHALLENGE_QUOTA_RESERVED,
                    ethers.zeroPadValue(senderAddress, 32),
                    ethers.toBeHex(nonce - 1n, 32),
                  ],
                  data: ethers.AbiCoder.defaultAbiCoder().encode(['uint256', 'uint256'], [reserve, quotaWei]),
                },
              ]
            : [],
        });
        return hash as T;
      }

      if (method === 'eth_getTransactionByHash') return (txs.get(String(params[0])) ?? null) as T;
      if (method === 'eth_getTransactionReceipt') return (receipts.get(String(params[0])) ?? null) as T;
      throw new Error(`UI Simulator: unsupported RPC method ${method}`);
    },
    async checkPendingCap() {
      return { latestNonce: nonce, pendingNonce: nonce, inFlightCount: 0n, cap: 64n, nearCap: false, atCap: false };
    },
    getCallCount: () => 0,
    destroy: () => undefined,
  };

  return {
    rpc,
    setActivated: (v: boolean) => {
      activated = v;
      if (v && nonce === 0n) {
        nonce = 1n;
        senderBalanceWei -= 21_000n * gasPriceWei;
      }
    },
    setQuotaWei: (w: bigint) => {
      quotaWei = w;
    },
    getQuotaWei: () => quotaWei,
    reset,
  };
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk);
  }
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {};
  return JSON.parse(text) as Record<string, unknown>;
}

function sendJson(res: ServerResponse, statusCode: number, data: unknown): void {
  res.writeHead(statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(toJson(data, false));
}

export async function startUiServer(port = PORT): Promise<{ server: http.Server; url: string }> {
  const config = await loadConfig();
  const simWallet = new ethers.Wallet('0x' + '11'.repeat(32));
  const simPayer = config.contracts.challengeSponsor;
  const simulator = createUiSimulator(config, simWallet.address, simPayer);

  let mode: 'simulation' | 'live-dry-run' = 'simulation';
  let liveRpc: RpcClient | null = null;
  let activeSlot: AccountSlot = 'WARMUP';

  const sseClients = new Set<ServerResponse>();

  const broadcastEvent = (eventName: string, payload: unknown): void => {
    const msg = `event: ${eventName}\ndata: ${toJson(payload, false)}\n\n`;
    for (const client of sseClients) {
      client.write(msg);
    }
  };

  const buildSimSession = (strategy: FallbackStrategy = 'queue'): GaslessSession => {
    const s = new GaslessSession({
      rpc: simulator.rpc,
      config,
      wallet: simWallet,
      payer: simPayer,
      fallbackStrategy: strategy,
      referenceMaxQuotaWei: ethers.parseEther('0.0024'),
    });
    attachListeners(s);
    return s;
  };

  let session: GaslessSession;

  const attachListeners = (s: GaslessSession): void => {
    s.on('stateChanged', (t) => broadcastEvent('stateChanged', { transition: t, snapshot: s.getSnapshot() }));
    s.on('quotaUpdated', (q) => broadcastEvent('quotaUpdated', { quota: q, snapshot: s.getSnapshot() }));
    s.on('txLifecycle', (e) => broadcastEvent('txLifecycle', { event: e, snapshot: s.getSnapshot() }));
    s.on('fallbackTriggered', (f) => broadcastEvent('fallbackTriggered', { fallback: f, snapshot: s.getSnapshot() }));
  };

  session = buildSimSession('queue');
  await session.sync();

  const buildPayload = () => ({
    mode,
    allowLiveBroadcast: ALLOW_LIVE_BROADCAST,
    configuredAccounts: listConfiguredAccounts(),
    network: {
      name: config.network.name,
      chainId: config.network.chainId,
      explorerUrl: config.network.explorerUrl,
      nativeSymbol: config.network.nativeSymbol,
    },
    contracts: config.contracts,
    presets: {
      runSuccess: { label: 'ReferenceApp.run(1) — Success', to: config.contracts.referenceApp, data: RUN_SUCCESS_DATA },
      runRevert: { label: 'ReferenceApp.run(0) — Revert (still burns quota)', to: config.contracts.referenceApp, data: RUN_REVERT_DATA },
    },
    snapshot: session.getSnapshot(),
  });

  const mimeTypes: Record<string, string> = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
  };

  const server = http.createServer(async (req, res) => {
    try {
      const urlObj = new URL(req.url || '/', `http://${HOST}:${port}`);
      const pathname = urlObj.pathname;

      // SSE endpoint for live engine events
      if (req.method === 'GET' && pathname === '/api/events') {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
        });
        sseClients.add(res);
        res.write(`event: init\ndata: ${toJson(buildPayload(), false)}\n\n`);
        req.on('close', () => sseClients.delete(res));
        return;
      }

      if (req.method === 'GET' && pathname === '/api/state') {
        sendJson(res, 200, buildPayload());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/mode') {
        const body = await readJsonBody(req);
        const requestedMode = body.mode === 'live-dry-run' ? 'live-dry-run' : 'simulation';
        const strategy = (String(body.fallbackStrategy || session.getFallbackStrategy()) as FallbackStrategy);

        if (liveRpc) {
          liveRpc.destroy();
          liveRpc = null;
        }

        if (requestedMode === 'simulation') {
          mode = 'simulation';
          simulator.reset();
          session = buildSimSession(strategy);
          await session.sync();
        } else {
          const slot = normalizeSlot(String(body.accountSlot || activeSlot || 'WARMUP'));
          assertNotControlAccountB(slot, 'interactive UI session');
          const { wallet } = loadAccountWallet(slot);
          activeSlot = slot;
          const payer = resolveSponsorAddress(
            config,
            String(body.payer || (slot === 'WARMUP' ? 'faucet' : 'challenge'))
          );
          liveRpc = createAtlanticRpc(config);
          mode = 'live-dry-run';
          session = new GaslessSession({
            rpc: liveRpc,
            config,
            wallet,
            accountSlot: slot,
            payer,
            fallbackStrategy: strategy,
          });
          attachListeners(session);
          await session.sync();
        }
        broadcastEvent('init', buildPayload());
        sendJson(res, 200, buildPayload());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/strategy') {
        const body = await readJsonBody(req);
        const strategy = String(body.strategy || 'queue') as FallbackStrategy;
        if (!['self-paid', 'queue', 'abort'].includes(strategy)) {
          sendJson(res, 400, { error: 'Invalid strategy. Use self-paid, queue, or abort.' });
          return;
        }
        session.setFallbackStrategy(strategy);
        broadcastEvent('init', buildPayload());
        sendJson(res, 200, buildPayload());
        return;
      }

      if (req.method === 'POST' && pathname === '/api/activate') {
        if (mode === 'simulation') {
          simulator.setActivated(true);
          await session.sync();
          broadcastEvent('init', buildPayload());
          sendJson(res, 200, { ok: true, mode, snapshot: session.getSnapshot() });
          return;
        }
        const resAct = await session.ensureActivated({ broadcast: false });
        broadcastEvent('init', buildPayload());
        sendJson(res, 200, { ok: true, mode, activationResult: resAct, snapshot: session.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/send') {
        const body = await readJsonBody(req);
        const preset = String(body.preset || 'custom');
        const to =
          preset === 'runSuccess' || preset === 'runRevert'
            ? config.contracts.referenceApp
            : ethers.getAddress(String(body.to || config.contracts.referenceApp));
        const data =
          preset === 'runSuccess'
            ? RUN_SUCCESS_DATA
            : preset === 'runRevert'
              ? RUN_REVERT_DATA
              : String(body.data || RUN_SUCCESS_DATA);
        const label =
          preset === 'runSuccess'
            ? 'ui-run(1)-success'
            : preset === 'runRevert'
              ? 'ui-run(0)-revert'
              : String(body.label || 'ui-custom-call');

        const broadcast = mode === 'simulation' ? true : ALLOW_LIVE_BROADCAST && Boolean(body.broadcast);
        const record = await session.execute(
          {
            label,
            to,
            data,
            explicitGasLimit: preset === 'runRevert' ? BigInt(config.gas.fallbackGasLimit) : null,
            isNegativeProbe: preset === 'runRevert',
          },
          { broadcast }
        );
        broadcastEvent('init', buildPayload());
        sendJson(res, 200, { ok: true, record, snapshot: session.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/recover') {
        if (mode === 'simulation') {
          simulator.setQuotaWei(ethers.parseEther('0.0024'));
        }
        const rec = await session.recover({
          drainQueue: true,
          broadcast: mode === 'simulation',
        });
        broadcastEvent('init', buildPayload());
        sendJson(res, 200, { ok: true, recovery: rec, snapshot: session.getSnapshot() });
        return;
      }

      if (req.method === 'POST' && pathname === '/api/reset') {
        if (mode === 'simulation') {
          const strat = session.getFallbackStrategy();
          simulator.reset();
          session = buildSimSession(strat);
          await session.sync();
        } else {
          await session.sync();
        }
        broadcastEvent('init', buildPayload());
        sendJson(res, 200, buildPayload());
        return;
      }

      // Static local UI assets (zero CDN)
      const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
      const safePath = path.resolve(UI_DIR, rel);
      if (!safePath.startsWith(UI_DIR)) {
        res.writeHead(403);
        res.end('Forbidden');
        return;
      }
      const ext = path.extname(safePath);
      const content = await readFile(safePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] || 'application/octet-stream' });
      res.end(content);
    } catch (err) {
      sendJson(res, 500, { error: redactError(err) });
    }
  });

  await new Promise<void>((resolve) => {
    server.listen(port, HOST, () => resolve());
  });

  const url = `http://${HOST}:${port}`;
  return { server, url };
}

const isDirect =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

if (isDirect) {
  startUiServer()
    .then(({ url }) => {
      console.log(`GaslessLoop Local Web UI running at ${url}`);
      console.log(`Mode: Offline Simulation Preview by default (0 gas spent, keys never enter the browser).`);
      console.log(`Live on-chain broadcast from UI: ${ALLOW_LIVE_BROADCAST ? 'ENABLED' : 'LOCKED OFF (safe preview)'}`);
    })
    .catch((err) => {
      console.error(toJson(redactError(err)));
      process.exitCode = 1;
    });
}
