# Submission Proof — GaslessLoop (Track 3)

- **Challenge:** Build Gasless on Pharos: Developer Challenge (Step 2)
- **Track:** Track 3 — Minimal Gasless App or Agent Loop
- **Deliverable:** **GaslessLoop** — reusable TypeScript `0x53` session engine (`src/core/`), autonomous Agent CLI (`src/cli/`), offline-ready local Web UI (`src/ui/`), and session-focused Agent Skill (`src/agent/SKILL.md`)
- **Repository:** https://github.com/onad1ocrypto/gaslessloop
- **License:** Apache-2.0 (`LICENSE`)
- **Network:** Pharos Atlantic Testnet v0.19.0 (Chain ID `688689`, native token `PROS`)
- **Secret Scan:** **PASSED** (`npm run scan:secrets` — 0 leaked keys, `.env` gitignored)
- **Attribution Method:** Per-transaction `0x53` envelope + receipt `gasUsed * effectiveGasPrice` + sender balance delta + decoded `ChallengeSponsor` / `FaucetSponsor` policy logs + pinned `remainingBudgetWei` reads. Shared Vault balance deltas are never used as standalone proof.

---

## 1. Mandatory Control Transaction (Account B — Not Counted as a Boundary)

- **Account B:** `0xFFB82378095CDB7115AEd609e8a1B8cBa42Ef1D0` (protected by hard-block against negative probes in both CLI and `GaslessSession`)
- **Control Tx Hash:** [`0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095`](https://atlantic.pharosscan.xyz/tx/0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095)
- **Type / Status:** `0x53` / `SUCCESS (0x1)`
- **Actual Gas Fee:** `0.000034266 PROS` · **Sender B Delta:** `0.0 PROS` · **Fee Bearer:** `ChallengeSponsor` (`0xfa219F1493D5ee63cEbC266327E40F0A299D431B`) via `SponsorRegistry`
- **Account B Budget After All Runs:** `0.00946523 PROS` (completely independent of Account A and untouched by negative probes)

---

## 2. Verified Boundaries (Executed via GaslessLoop Engine)

| Boundary | Category | Mode | Verdict | Proof File |
| :--- | :--- | :--- | :--- | :--- |
| **Boundary A** — Identity & Call Isolation | `A-Isolation` | `broadcast` (on-chain + preflight) | **PASS** | [`evidence/boundary-a-isolation.json`](evidence/boundary-a-isolation.json) |
| **Boundary B** — Fee Attribution & Revert Quota Accounting | `B-FeeAttribution` | `broadcast` (on-chain) | **PASS** | [`evidence/boundary-b-attribution.json`](evidence/boundary-b-attribution.json) |
| **Boundary C** — Mid-Session Quota Exhaustion, Fallback & Recovery | `C-SessionExhaustion` | `dry-run` (deterministic engine proof) | **PASS** | [`evidence/boundary-c-exhaustion.json`](evidence/boundary-c-exhaustion.json) |

Full per-check breakdown: [`evidence/BOUNDARY.md`](evidence/BOUNDARY.md) · [`evidence/FEE_ATTRIBUTION.md`](evidence/FEE_ATTRIBUTION.md)

---

## 3. Confirmed On-Chain Transactions (Pharos Atlantic `688689`)

| Step / Boundary | Type | Receipt | Sender | Actual Fee | Sender Delta | Fee Bearer | Classification | Explorer |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `gaslessloop-boundary-a/cSpoof` | `0x53` | REVERTED (`0x0`) | `0x35824E15...ACb8` | `0.00002912 PROS` | `-0.00002912 PROS` | Sender C | `SPONSOR_DECLINED_AT_EXECUTION` | [`0x7028cc0d58...`](https://atlantic.pharosscan.xyz/tx/0x7028cc0d58d961ee56edb401d24a0ed8fbb82bd87e0a3d085f508f22e87edafb) |
| `gaslessloop-boundary-a/aTamperValue` | `0x53` | REVERTED (`0x0`) | `0xE6042E6d...94f8` | `0.000027399 PROS` | `-0.000027399 PROS` | Sender A (`aBudgetIntact: true`) | `SPONSOR_DECLINED_AT_EXECUTION` | [`0xae9755fad6...`](https://atlantic.pharosscan.xyz/tx/0xae9755fad61b7471d18444f3bc758d4134fd7452a4e0c22bc12e7a57589f24b1) |
| `gaslessloop-boundary-a/bControl` | `0x53` | SUCCESS (`0x1`) | `0xFFB82378...f1D0` | `0.000034266 PROS` | `0.0 PROS` | ChallengeSponsor (`0xfa21...431B`) | `SPONSORED_EXECUTION_SUCCESS` | [`0x934d81e3dc...`](https://atlantic.pharosscan.xyz/tx/0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095) |
| `gaslessloop-boundary-b/aRevert` | `0x53` | REVERTED (`0x0`) | `0xE6042E6d...94f8` | `0.000034233 PROS` | `0.0 PROS` | ChallengeSponsor (`quotaBurnedOnRevert: true`) | `SPONSORED_EXECUTION_REVERTED` | [`0x14b72e725b...`](https://atlantic.pharosscan.xyz/tx/0x14b72e725b948199ba9d47990bfb0c76ef55fd79eea52d468b3cac82a8e26c9c) |
| `gaslessloop-boundary-b/aDirectWillPay` | `0x2` | SUCCESS (`0x1`) | `0xE6042E6d...94f8` | `0.00002995 PROS` | `-0.00002995 PROS` | Sender A (`bBudgetIndependentOfA: true`) | `SELF_PAID_STANDARD_TX` | [`0x01dab207e1...`](https://atlantic.pharosscan.xyz/tx/0x01dab207e16f001e164cccc3e620689f4c4752e6eb815e90669211001a570b0e) |

Also archived from Step 2 baseline warmup/exercise runs in `evidence/FEE_ATTRIBUTION.md`:
- `0xf573feb835...` (C spoof), `0x41a356371a...` (A tamper), `0xccc99d5fe7...` (A `run(0)` revert burning quota `0.02 -> 0.0185`), `0x132e6afaf8...` (direct `willPay`).

---

## 4. Expected Protocol Behavior vs Actual Discrepancies

- **Expected protocol behavior (not vulnerabilities):**
  1. Target revert (`ReferenceApp.run(0)`) after `willPay` returns `true` preserves quota reservation (`0.0015 PROS`) and charges `ChallengeSponsor` actual gas (`0.000034233 PROS`) while keeping sender balance delta at `0 PROS`.
  2. Sponsor decline at execution on Atlantic v0.19.0 still includes the `0x53` transaction with status `0x0`, charges the sender gas, and leaves sponsor quota untouched (`aBudgetIntact: true`).
  3. Direct `0x02` calls to `ISponsor.willPay` charge the sender directly and do not consume sponsor quota.
- **Actual discrepancy noted (documentation only, not a chain bug):**
  - `PharosNetwork/pharos-proposal` specifies a 6-field EOA `payer_digest` (`[chain_id, sender, nonce, max_priority_fee_per_gas, max_fee_per_gas, gas_limit]`, verified byte-for-byte against the official `chain_id = 1337` test vector `0x53f8aa...` in `test/tx53.test.ts`), whereas `starter-kit/skills/pharos-sponsored-tx/SKILL.md` illustrates a 9-field EOA digest including `(to, value, data)`. `src/core/tx53.ts` uses the canonical 6-field EIP digest by default and exposes the 9-field helper explicitly as `payerAuthDigestExtended9Field`.

---

## 5. Independent Reproduction Commands (Fresh Reviewer Accounts)

```bash
git clone https://github.com/onad1ocrypto/gaslessloop
cd gaslessloop
npm ci
npm run build
npm test                         # 15/15 offline unit tests incl. official chain_id 1337 0x53 vector

# Safe offline demos (0 RPC / 0 gas):
npm run session -- --simulate --fallback queue
npm run demo:ui                  # Opens local Web UI at http://127.0.0.1:5173 (keys stay server-side)

# Live Pharos Atlantic verification with fresh reviewer accounts:
cp .env.example .env             # Populate PRIVATE_KEY_WARMUP, PRIVATE_KEY_A, PRIVATE_KEY_B, PRIVATE_KEY_C
npm run status                   # Read-only activation + quota + session state
npm run verify                   # Dry-run boundary preview (0 gas spent)
npm run verify -- --broadcast    # Live boundary proofs against ChallengeSponsor (688689)
npm run scan:secrets             # Must pass with 0 findings
```

## 6. Evidence & Artifact Index

- [`snapshots/initial-snapshot-20261209-112526.json`](snapshots/initial-snapshot-20261209-112526.json) — initial pre-exercise account snapshot (public addresses/balances only)
- [`evidence/BOUNDARY.md`](evidence/BOUNDARY.md) — boundary checks & verdicts
- [`evidence/FEE_ATTRIBUTION.md`](evidence/FEE_ATTRIBUTION.md) — full fee attribution ledger
- [`evidence/boundary-run-summary.json`](evidence/boundary-run-summary.json) — machine-readable summary (`allPassed: true`)
- [`src/agent/SKILL.md`](src/agent/SKILL.md) — session-focused AI agent skill extending the starter kit
