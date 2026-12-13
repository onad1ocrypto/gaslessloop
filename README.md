<p align="left">
  <img src="./assets/logo.svg" alt="GaslessLoop Logo" width="76" />
</p>

# GaslessLoop

> **Activate once, run gasless after — with automatic proof of who paid what.**
>
> Submission for the **Pharos "Build Gasless on Pharos: Developer Challenge"** (Track 3 — Minimal Gasless App or Agent Loop) on **Pharos Atlantic Testnet v0.19.0** (`chainId 688689`, token `PROS`).

## What & Why

Native sponsored transactions (`type 0x53`) on Pharos let a sender keep its own `msg.sender` and nonce while a sponsor contract (`ISponsor.willPay`, selector `0x1e0cf379`) pays gas from `SponsorRegistry`. However, building production apps or autonomous agents on `0x53` exposes four non-obvious protocol realities:

1. **Accounts must be activated once** before `0x53` sponsorship (never-broadcast accounts fail with `INVALID_ACCOUNT_ADDRESS`).
2. **Sponsor declines still land on-chain (`status = 0x0`) and charge the sender gas** — so blind submission burns sender balance and nonce.
3. **Target reverts after `willPay` approval still burn sponsor quota** (and the payer still pays `gasUsed × effectiveGasPrice`), while sender balance delta remains `0`.
4. **Shared Vault balance deltas cannot prove who paid** — per-transaction attribution requires combining the `0x53` envelope, receipt `gasUsed × effectiveGasPrice`, sender balance delta, decoded Payer logs, and pinned `remainingBudgetWei` reads.

**GaslessLoop** packages these rules into a reusable TypeScript SDK + session state machine (**80% engine**) and two thin demos (**20% demos**) calling the exact same engine:

- **Core Engine (`src/core/`):** canonical 14-field `0x53` RLP encoder/signer/decoder (verified against the official `chain_id 1337` test vector), activation checker (`eth_getProof` + nonce + balance), multi-sponsor preflight & `+20%` gas sizer, 3-layer fee attribution forensics, `GaslessSession` state machine (`UNACTIVATED → ACTIVE → DEGRADED → EXHAUSTED → FALLBACK_SELF_PAID | FALLBACK_QUEUED | FALLBACK_ABORTED → RECOVERED`), and automated report + secret-scan tooling.
- **Demo 1 — Agent CLI (`src/cli/`):** `status`, `activate`, `send`, `session`, `verify`, `report` (dry-run by default; Account B hard-blocked from negative probes).
- **Demo 2 — Local Web UI (`src/ui/`):** offline-ready dashboard (`http://localhost:5173`, zero CDN, private keys never leave the server) streaming live `GaslessSession` events over SSE.

## Local Web UI Preview (`npm run demo:ui`)

- **Try Interactive Browser Simulator (GitHub Pages — 0 keys, 0 install):** https://onad1ocrypto.github.io/gaslessloop/
  *(Client-side simulator preview of the `GaslessSession` state machine & 3-layer fee forensics. For live Pharos Atlantic `688689` execution with `.env` keys kept strictly server-side, clone and run `npm run demo:ui` locally.)*

### 1. Session State Topology, Quota Oscilloscope & Operation Workbench (Paper Theme)

![GaslessLoop Paper Theme — Session Topology and Quota Oscilloscope](./assets/preview-paper-session.png)

### 2. Reserve vs Actual Settlement Chart & 3-Layer Fee Attribution Ledger

![GaslessLoop 3-Layer Fee Attribution Ledger and Settlement Chart](./assets/preview-paper-forensics.png)

### 3. Preflight Exhaustion Intercept & Fallback Queue (Carbon Theme)

![GaslessLoop Carbon Theme — Preflight Intercept and Fallback Queue](./assets/preview-carbon-intercept.png)

## Quickstart (Reproducible from Scratch)

Requirements: **Node.js 20+**.

```bash
cd gaslessloop
npm ci
npm run build
npm test
```

### 1. Offline Preview (0 RPC calls, 0 gas spent)

```bash
# Run the full session lifecycle offline (activate -> gasless ops -> exhaustion -> queue fallback -> recovery)
npm run session -- --simulate --fallback queue

# Launch the local Web UI preview (http://localhost:5173)
npm run demo:ui
```

### 2. Live Pharos Atlantic (Dry-Run First)

```bash
cp .env.example .env
# Populate PRIVATE_KEY_WARMUP and/or PRIVATE_KEY_A, PRIVATE_KEY_B, PRIVATE_KEY_C (NEVER commit .env)

# Read-only status: activation, balances, sponsor quotas, and session state
npm run status

# Dry-run activation check (skips automatically if already active)
npm run activate -- --account warmup

# Dry-run sponsored 0x53 call (ReferenceApp.run(1))
npm run send -- --account warmup --payer faucet --to 0x8C8bd92385A2945b1C9Dc3e6E33b4b24E09c0983 --data 0xa444f5e90000000000000000000000000000000000000000000000000000000000000001

# Dry-run boundary verification suite (0 gas spent)
npm run verify

# Generate evidence/FEE_ATTRIBUTION.md and evidence/BOUNDARY.md + run secret scan
npm run report
npm run scan:secrets
```

### 3. Live On-Chain Broadcast (When Ready)

Every mutating command requires an explicit `--broadcast` flag:

```bash
npm run verify -- --broadcast
npm run report
npm run scan:secrets
```

## Architecture

```text
gaslessloop/
├── config/atlantic.json           # Chain 688689, RPC limits, Faucet/Challenge/Targeted/ReferenceApp/Registry
├── src/
│   ├── index.ts                   # Public SDK barrel
│   ├── core/
│   │   ├── config.ts              # Config + .env loader, Account B guard, hex secret redactor
│   │   ├── rpc.ts                 # Throttled JSON-RPC client (650ms spacing, 64 pending cap guard)
│   │   ├── tx53.ts                # 14-field 0x53 RLP encoder/decoder/signer, EIP-2 low-s, PaymentContext
│   │   ├── activation.ts          # eth_getProof + nonce + balance check & 1-time self-activation
│   │   ├── sponsor.ts             # Preflight, ceil(est*1.20) gas sizer, submit, 3-layer fee attribution
│   │   ├── session.ts             # GaslessSession state machine, fallback strategies, EventEmitter
│   │   └── evidence.ts            # FEE_ATTRIBUTION.md / BOUNDARY.md generators + secret scanner
│   ├── cli/index.ts               # status | activate | send | session | verify | report
│   ├── ui/                        # Local HTTP + SSE server & offline vanilla dashboard (zero CDN)
│   └── agent/SKILL.md             # Session-focused agent skill extending starter-kit SKILL.md
├── scripts/verify/                # Boundary A (isolation), Boundary B (attribution), Boundary C (exhaustion), secret-scan
├── test/                          # Offline unit tests (node:test) incl. official chain_id 1337 vector
├── snapshots/                     # Public account/quota snapshots (no keys)
└── evidence/                      # Generated JSON proofs, FEE_ATTRIBUTION.md, BOUNDARY.md
```

## Contracts (Pharos Atlantic v0.19.0 — Chain ID 688689)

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
- **Expected protocol behavior vs discrepancy:** All reports distinguish normal Pharos `0x53` behavior (e.g., approved revert consuming quota, decline charging sender) from actual discrepancies (such as the 6-field EIP vs 9-field starter-kit `SKILL.md` EOA digest documentation note).
- **License:** Apache-2.0 — see [`LICENSE`](LICENSE).
