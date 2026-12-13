<div align="center">
  <img src="./assets/logo.svg" alt="GaslessLoop Logo" width="84" />
  <h1>GaslessLoop</h1>
  <p><strong>Activate once, run gasless after. Automatic 3-layer proof of who paid what on Pharos Atlantic.</strong></p>
  <p>
    Reusable TypeScript <code>0x53</code> sponsored-transaction session engine, autonomous Agent CLI, local telemetry Web UI, and boundary verification suite for the <strong>Pharos Build Gasless Developer Challenge (Track 3)</strong> on Pharos Atlantic v0.19.0 (Chain ID <code>688689</code>, token <code>PROS</code>).
  </p>

  <p>
    <a href="https://onad1ocrypto.github.io/gaslessloop/"><img src="https://img.shields.io/badge/Interactive_Preview-GitHub_Pages-1BD99A?style=for-the-badge" alt="Interactive Preview" /></a>
    <a href="./SUBMISSION_PROOF.md"><img src="https://img.shields.io/badge/On--Chain_Proof-SUBMISSION__PROOF.md-141713?style=for-the-badge" alt="Submission Proof" /></a>
    <a href="https://atlantic.pharosscan.xyz"><img src="https://img.shields.io/badge/Pharos_Atlantic-Chain_688689-D94322?style=for-the-badge" alt="Pharos Atlantic 688689" /></a>
  </p>

  <p>
    <a href="https://github.com/onad1ocrypto/gaslessloop/actions/workflows/ci.yml"><img src="https://github.com/onad1ocrypto/gaslessloop/actions/workflows/ci.yml/badge.svg" alt="CI" /></a>
    <img src="https://img.shields.io/badge/Node-20%2B-339933?style=flat" alt="Node 20+" />
    <img src="https://img.shields.io/badge/TypeScript-5.7-3178C6?style=flat" alt="TypeScript" />
    <img src="https://img.shields.io/badge/ethers-v6-2535A0?style=flat" alt="ethers v6" />
    <a href="./LICENSE"><img src="https://img.shields.io/badge/License-Apache_2.0-464C45?style=flat" alt="Apache-2.0 License" /></a>
  </p>
</div>

---

## Why GaslessLoop

Native sponsored transactions (`type 0x53`) on Pharos let a sender keep its own `msg.sender` and nonce while a sponsor contract (`ISponsor.willPay`, selector `0x1e0cf379`) funds gas from `SponsorRegistry`. Building production apps or autonomous agents on `0x53` requires handling four non-obvious protocol behaviors:

1. **One-time account activation:** Never-broadcast addresses fail with `INVALID_ACCOUNT_ADDRESS`; the sender must exist on-chain first.
2. **Sponsor declines still land on-chain (`status 0x0`) and charge sender gas:** Blindly broadcasting when quota is exhausted burns the sender's PROS and nonce.
3. **Approved target reverts still burn sponsor quota:** `willPay` commits before the target call, so `ReferenceApp.run(0)` reverts (`0x0`) while consuming the upfront quota reservation and charging the sponsor (`senderDelta = 0`).
4. **Shared Vault balance deltas are not valid attribution proof:** Proving who paid requires combining the `0x53` envelope, receipt `gasUsed * effectiveGasPrice`, sender balance delta, decoded Payer logs, and pinned `remainingBudgetWei` reads.

**GaslessLoop** encapsulates all four rules into one reusable session engine (**80% engine**) driving two thin demos (**20% demos**):

- **Core Engine (`src/core/`):** 14-field `0x53` RLP encoder/decoder/signer (verified byte-for-byte against the official `chain_id 1337` EIP test vector), activation checker (`eth_getProof` + nonce + balance), multi-sponsor preflight + `ceil(estimate * 1.20)` gas sizer, 3-layer fee forensics, `GaslessSession` state machine (`UNACTIVATED -> ACTIVE -> DEGRADED -> EXHAUSTED -> FALLBACK_SELF_PAID | FALLBACK_QUEUED | FALLBACK_ABORTED -> RECOVERED`), and secret-safe report generators.
- **Demo 1 (Agent CLI, `src/cli/`):** `status`, `activate`, `send`, `session`, `verify`, `report` (dry-run by default; control Account B hard-blocked from negative probes).
- **Demo 2 (Local Web UI, `src/ui/`):** offline-ready protocol console (`http://127.0.0.1:5173`, zero CDN, private keys stay server-side) streaming live `GaslessSession` events over SSE.

---

## Real Output & Live JSON Forensics

Every JSON block below is genuine output produced by GaslessLoop and archived in [`evidence/`](evidence/).

### 1. Live On-Chain Boundary Verification Summary (`npm run verify -- --broadcast`)

```json
{
  "broadcast": true,
  "allPassed": true,
  "secretScanPassed": true,
  "boundaries": [
    { "id": "boundary-a-isolation", "mode": "broadcast", "passed": true },
    { "id": "boundary-b-attribution", "mode": "broadcast", "passed": true },
    { "id": "boundary-c-exhaustion", "mode": "dry-run", "passed": true }
  ]
}
```

### 2. Live 3-Layer Fee Attribution JSON (Approved `0x53` Target Revert, Block `34554335`)

Excerpt from [`evidence/boundary-b-attribution.json`](evidence/boundary-b-attribution.json) for Account A calling `ReferenceApp.run(0)` on Pharos Atlantic ([`0x14b72e725b...`](https://atlantic.pharosscan.xyz/tx/0x14b72e725b948199ba9d47990bfb0c76ef55fd79eea52d468b3cac82a8e26c9c)):

```json
{
  "txHash": "0x14b72e725b948199ba9d47990bfb0c76ef55fd79eea52d468b3cac82a8e26c9c",
  "blockNumber": "34554335",
  "type": "0x53",
  "status": "REVERTED (0x0)",
  "gasUsed": "34233",
  "effectiveGasPriceGwei": "1.0",
  "upfrontBudgetPros": "0.0015",
  "actualGasFeePros": "0.000034233",
  "senderDeltaPros": "0.0",
  "sponsorApproved": true,
  "feeBearer": "Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry",
  "classification": "SPONSORED_EXECUTION_REVERTED",
  "quotaBeforePros": "0.0185",
  "quotaAfterPros": "0.017"
}
```

### 3. Autonomous Session Lifecycle Trace (`npm run session -- --simulate --fallback queue`)

```text
Step 1: Simulating one-time activation (nonce 0 -> 1)...
  [STATE] UNACTIVATED -> ACTIVE  (quota: 0.0022 PROS)
Step 2: Executing gasless op #1 (ReferenceApp.run(1))...
  -> mode=sponsored-0x53 status=SUCCESS (0x1) whoPaid=Payer (0xfa21...431B) via SponsorRegistry
Step 3: Executing gasless op #2 (ReferenceApp.run(1))...
  [STATE] ACTIVE -> DEGRADED  (quota: 0.00088 PROS)
Step 4: Executing gasless op #3 (ReferenceApp.run(1))...
  [STATE] DEGRADED -> EXHAUSTED  (quota: 0.00022 PROS)
Step 5: Executing gasless op #4 (ReferenceApp.run(1))...
  [STATE] EXHAUSTED -> FALLBACK_QUEUED  (1 queued, 0 sender gas wasted)
Final Step: Sponsor quota replenished -> Recovery...
  [STATE] FALLBACK_QUEUED -> RECOVERED -> ACTIVE  (drainedQueuedOps=1)
```

---

## Confirmed On-Chain Evidence (Pharos Atlantic `688689`)

Full evidence and methodology in [`SUBMISSION_PROOF.md`](SUBMISSION_PROOF.md), [`evidence/BOUNDARY.md`](evidence/BOUNDARY.md), and [`evidence/FEE_ATTRIBUTION.md`](evidence/FEE_ATTRIBUTION.md).

| Step / Boundary | Type | Receipt | Actual Fee | Sender Delta | Fee Bearer | Explorer |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| **Control B** (reused clean control) | `0x53` | SUCCESS (`0x1`) | `0.000034266 PROS` | `0.0 PROS` | ChallengeSponsor (`0xfa21...431B`) | [`0x934d81e3dc...`](https://atlantic.pharosscan.xyz/tx/0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095) |
| **Boundary A** C spoof `payerData` | `0x53` | REVERTED (`0x0`) | `0.00002912 PROS` | `-0.00002912 PROS` | Sender C (declined) | [`0x7028cc0d58...`](https://atlantic.pharosscan.xyz/tx/0x7028cc0d58d961ee56edb401d24a0ed8fbb82bd87e0a3d085f508f22e87edafb) |
| **Boundary A** A tamper `value = 1 wei` | `0x53` | REVERTED (`0x0`) | `0.000027399 PROS` | `-0.000027399 PROS` | Sender A (`aBudgetIntact: true`) | [`0xae9755fad6...`](https://atlantic.pharosscan.xyz/tx/0xae9755fad61b7471d18444f3bc758d4134fd7452a4e0c22bc12e7a57589f24b1) |
| **Boundary B** A `run(0)` target revert | `0x53` | REVERTED (`0x0`) | `0.000034233 PROS` | `0.0 PROS` | ChallengeSponsor (`quotaBurnedOnRevert: true`) | [`0x14b72e725b...`](https://atlantic.pharosscan.xyz/tx/0x14b72e725b948199ba9d47990bfb0c76ef55fd79eea52d468b3cac82a8e26c9c) |
| **Boundary B** A direct `0x02` `willPay` | `0x2` | SUCCESS (`0x1`) | `0.00002995 PROS` | `-0.00002995 PROS` | Sender A (`bBudgetIndependentOfA: true`) | [`0x01dab207e1...`](https://atlantic.pharosscan.xyz/tx/0x01dab207e16f001e164cccc3e620689f4c4752e6eb815e90669211001a570b0e) |

---

## Local Web UI Preview (`npm run demo:ui`)

- **Try Interactive Browser Simulator (GitHub Pages, 0 keys, 0 install):** https://onad1ocrypto.github.io/gaslessloop/
  *(Client-side simulator preview of `GaslessSession` and 3-layer fee forensics. For live Pharos Atlantic `688689` execution with `.env` keys kept strictly server-side, clone and run `npm run demo:ui` locally.)*

### 1. Session State Topology, Quota Oscilloscope & Operation Workbench (Paper Theme)

![GaslessLoop Paper Theme — Session Topology and Quota Oscilloscope](./assets/preview-paper-session.png)

### 2. Reserve vs Actual Settlement Chart & 3-Layer Fee Attribution Ledger

![GaslessLoop 3-Layer Fee Attribution Ledger and Settlement Chart](./assets/preview-paper-forensics.png)

### 3. Preflight Exhaustion Intercept & Fallback Queue (Carbon Theme)

![GaslessLoop Carbon Theme — Preflight Intercept and Fallback Queue](./assets/preview-carbon-intercept.png)

---

## Using GaslessLoop as a TypeScript SDK

```ts
import {
  loadConfig,
  loadAccountWallet,
  createAtlanticRpc,
  GaslessSession,
  referenceAppIface,
} from 'gaslessloop';

const config = await loadConfig();
const { wallet } = loadAccountWallet('A');
const rpc = createAtlanticRpc(config);

const session = new GaslessSession({
  rpc,
  config,
  wallet,
  accountSlot: 'A',
  payer: config.contracts.challengeSponsor,
  fallbackStrategy: 'queue', // 'queue' | 'self-paid' | 'abort'
});

session.on('stateChanged', (t) => console.log(`${t.from} -> ${t.to}: ${t.reason}`));

await session.ensureActivated({ broadcast: false });
const record = await session.execute(
  {
    label: 'run-1',
    to: config.contracts.referenceApp,
    data: referenceAppIface.encodeFunctionData('run', [1n]),
  },
  { broadcast: false } // dry-run by default; pass true to submit on Atlantic
);
console.log(record.whoPaid, record.status);
rpc.destroy();
```

---

## Quickstart & Independent Reproduction

Requirements: **Node.js 20+**.

### Offline Verification & Demos (0 RPC calls, 0 gas spent)

```bash
git clone https://github.com/onad1ocrypto/gaslessloop
cd gaslessloop
npm ci
npm run build          # expect: exit 0
npm test               # expect: 50 pass, 0 fail (incl. official chain_id 1337 0x53 vector)
npm run scan:secrets   # expect: findings: []
npm run session -- --simulate --fallback queue   # expect: ends with RECOVERED
npm run demo:ui        # optional: opens local Web UI at http://127.0.0.1:5173
```

No `.env` is needed for any command in this section. CI runs build + tests + simulate + secret-scan on Node 20 & 22 on every push.

### Live Pharos Atlantic Verification (Fresh Reviewer Accounts)

```bash
cp .env.example .env             # Populate PRIVATE_KEY_WARMUP, PRIVATE_KEY_A/B/C (never commit .env)
npm run status                   # Read-only activation + budgets + session state
npm run activate -- --account warmup
npm run verify                   # Dry-run boundary preview (0 gas spent)
npm run verify -- --broadcast    # Live boundary proofs against ChallengeSponsor (688689)
npm run report                   # Regenerate evidence/FEE_ATTRIBUTION.md & evidence/BOUNDARY.md
npm run scan:secrets             # Verify zero private key leaks
```

---

## Architecture

```text
gaslessloop/
├── .github/workflows/ci.yml       # Automated build, 50 unit tests, simulation & secret scan (Node 20 & 22)
├── config/atlantic.json           # Chain 688689, RPC limits, Faucet/Challenge/Targeted/ReferenceApp/Registry
├── src/
│   ├── index.ts                   # Public SDK barrel
│   ├── core/
│   │   ├── config.ts              # Config + .env loader, Account B hard-block, hex secret redactor
│   │   ├── rpc.ts                 # Throttled JSON-RPC client (650ms spacing, 64 pending cap guard)
│   │   ├── tx53.ts                # 14-field 0x53 RLP encoder/decoder/signer, EIP-2 low-s, PaymentContext
│   │   ├── activation.ts          # eth_getProof + nonce + balance check & 1-time self-activation
│   │   ├── sponsor.ts             # Preflight, ceil(est*1.20) gas sizer, submit, 3-layer fee attribution
│   │   ├── session.ts             # GaslessSession state machine, fallback strategies, EventEmitter
│   │   └── evidence.ts            # FEE_ATTRIBUTION.md / BOUNDARY.md generators + secret scanner
│   ├── cli/index.ts               # status | activate | send | session | verify | report
│   ├── ui/                        # Local HTTP + SSE server & offline Paper/Carbon dashboard (zero CDN)
│   └── agent/SKILL.md             # Session-focused AI agent skill extending starter-kit SKILL.md
├── docs/                          # Static GitHub Pages interactive simulator preview
├── scripts/verify/                # Boundary A (isolation), Boundary B (attribution), Boundary C (exhaustion), secret-scan
├── test/                          # Offline unit tests (node:test) incl. official chain_id 1337 vector
├── snapshots/                     # Public account/quota snapshots (no keys)
├── evidence/                      # Committed JSON proofs, FEE_ATTRIBUTION.md, BOUNDARY.md
├── SUBMISSION_PROOF.md            # Root reviewer proof pack
└── LICENSE                        # Apache-2.0
```

## Contracts (Pharos Atlantic v0.19.0, Chain ID `688689`)

| Contract | Address | Role |
| :--- | :--- | :--- |
| `FaucetSponsor` | `0x0873E89858D3B08da1B7Bd63a8846a12FfdB1356` | Permissionless demo sponsor (`0.01 PROS / 24h` per sender) |
| `ChallengeSponsor` | `0xfa219F1493D5ee63cEbC266327E40F0A299D431B` | Step 2 quota sponsor for A/B/C verification |
| `TargetedSponsor` | `0x78e4F60a08118F57b63f063bAC296cC38a4adA66` | Allowlisted-target sponsor |
| `ReferenceApp` | `0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983` | `run(n)` succeeds for `n > 0`, reverts for `n == 0` |
| `SponsorRegistry` | `0x6971878d08a820dcd2ac83a879752788ade4f6c5` | Locked vault balances, gas-price caps, exit status |

## Security, Proof & License

- **Submission Proof & Evidence:** see [`SUBMISSION_PROOF.md`](SUBMISSION_PROOF.md), [`evidence/BOUNDARY.md`](evidence/BOUNDARY.md), and [`evidence/FEE_ATTRIBUTION.md`](evidence/FEE_ATTRIBUTION.md).
- **No private keys in git or browser:** `.env` is gitignored, UI keys stay strictly server-side, error output redacts 64+ hex strings, and `npm run scan:secrets` scans tracked files against configured `.env` secrets and hardcoded assignments.
- **Account B protection:** Negative, tamper, spoof, and `run(0)` probes on Account B are hard-blocked in both `GaslessSession` and the CLI.
- **Expected protocol behavior vs discrepancy:** All reports distinguish normal Pharos `0x53` behavior (approved revert consuming quota, decline charging sender) from documentation discrepancies (6-field EIP vs 9-field starter-kit `SKILL.md` EOA digest note).
- **License:** Apache-2.0 — see [`LICENSE`](LICENSE).
