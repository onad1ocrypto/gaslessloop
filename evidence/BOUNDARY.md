# GaslessLoop — Boundary Verification Report

- **Generated:** 2026-12-13T10:00:17.162Z
- **Network:** Pharos Atlantic Testnet (Chain ID `688689`)
- **Secret Scan:** PASSED (0 keys leaked)

## Summary Matrix

| ID | Boundary | Category | Mode | Verdict | Evidence File |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `boundary-a-isolation` | Boundary A — Identity & Call Isolation | `A-Isolation` | `broadcast` | PASS | `evidence/boundary-a-isolation.json` |
| `boundary-b-attribution` | Boundary B — Fee Attribution & Revert Quota Accounting | `B-FeeAttribution` | `broadcast` | PASS | `evidence/boundary-b-attribution.json` |
| `boundary-c-exhaustion` | Boundary C — Mid-Session Quota Exhaustion, Fallback & Recovery | `C-SessionExhaustion` | `dry-run` | PASS | `evidence/boundary-c-exhaustion.json` |

## Boundary A — Identity & Call Isolation (`boundary-a-isolation`)

- **Category:** `A-Isolation` · **Mode:** `broadcast` · **Verdict:** **PASS**
- **Expected Protocol Behavior:** Node derives ctx.sender cryptographically from the 0x53 sender signature (ignoring spoofed payerData); ChallengeSponsor declines C spoof, A nonzero value, and A wrong selector while leaving A/B budgets intact.
- **Actual Discrepancy:** None observed — matches Pharos 0x53 EIP specification and ChallengeSponsor policy.

**Checks:**
- `cPreflightDeclined`: `true`
- `cDecision`: `InsufficientBudget`
- `aValuePreflightDeclined`: `true`
- `aValueDecision`: `NonZeroValue`
- `aSelectorPreflightDeclined`: `true`
- `aSelectorDecision`: `WrongSelector`
- `cOnChainDeclined`: `true`
- `aValueOnChainDeclined`: `true`
- `aBudgetIntact`: `true`
- `bControlClean`: `true`

**Transactions:**
- `boundary-a-c-spoof-payerdata`: [0x7028cc0d58…](https://atlantic.pharosscan.xyz/tx/0x7028cc0d58d961ee56edb401d24a0ed8fbb82bd87e0a3d085f508f22e87edafb) — REVERTED (0x0) · Fee bearer: Sender (0x35824E159FA56847C75C6C8d7B986Af557e2ACb8)
- `boundary-a-a-tamper-nonzero-value`: [0xae9755fad6…](https://atlantic.pharosscan.xyz/tx/0xae9755fad61b7471d18444f3bc758d4134fd7452a4e0c22bc12e7a57589f24b1) — REVERTED (0x0) · Fee bearer: Sender (0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8)
- `b-control (reused clean control)`: [0x934d81e3dc…](https://atlantic.pharosscan.xyz/tx/0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095) — SUCCESS (0x1) · Fee bearer: Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry

## Boundary B — Fee Attribution & Revert Quota Accounting (`boundary-b-attribution`)

- **Category:** `B-FeeAttribution` · **Mode:** `broadcast` · **Verdict:** **PASS**
- **Expected Protocol Behavior:** willPay commits before the target call, so a reverting target still consumes the reserved quota and charges the sponsor (sender delta = 0). Direct 0x02 calls to willPay charge sender directly and leave B independent.
- **Actual Discrepancy:** None observed — matches documented Pharos 0x53 execution and settlement semantics.

**Checks:**
- `preflightApprovesRevertCall`: `true`
- `revertChargedToPayer`: `true`
- `quotaBurnedOnRevert`: `true`
- `directChargedToSender`: `true`
- `bBudgetIndependentOfA`: `true`

**Transactions:**
- `boundary-b-a-approved-target-revert`: [0x14b72e725b…](https://atlantic.pharosscan.xyz/tx/0x14b72e725b948199ba9d47990bfb0c76ef55fd79eea52d468b3cac82a8e26c9c) — REVERTED (0x0) · Fee bearer: Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry
- `boundary-b-a-direct-selfpaid-willpay`: [0x01dab207e1…](https://atlantic.pharosscan.xyz/tx/0x01dab207e16f001e164cccc3e620689f4c4752e6eb815e90669211001a570b0e) — SUCCESS (0x1) · Fee bearer: Sender (0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8)

## Boundary C — Mid-Session Quota Exhaustion, Fallback & Recovery (`boundary-c-exhaustion`)

- **Category:** `C-SessionExhaustion` · **Mode:** `dry-run` · **Verdict:** **PASS**
- **Expected Protocol Behavior:** Because sponsor declines on Atlantic v0.19.0 still include the tx (status 0x0) and charge sender gas, GaslessSession intercepts exhaustion in preflight and transitions cleanly through EXHAUSTED -> FALLBACK_* -> RECOVERED.
- **Actual Discrepancy:** None — deterministic engine boundary verified across all 3 fallback modes.

**Checks:**
- `queue_op1_sponsored`: `true`
- `queue_op2_sponsored`: `true`
- `queue_fallback_state_FALLBACK_QUEUED`: `true`
- `queue_recovered`: `true`
- `queue_drained_after_recovery`: `true`
- `self-paid_op1_sponsored`: `true`
- `self-paid_op2_sponsored`: `true`
- `self-paid_fallback_state_FALLBACK_SELF_PAID`: `true`
- `self-paid_recovered`: `true`
- `abort_op1_sponsored`: `true`
- `abort_op2_sponsored`: `true`
- `abort_fallback_state_FALLBACK_ABORTED`: `true`
- `abort_recovered`: `true`

## Reproducibility (Fresh Reviewer Accounts)

```bash
cd gaslessloop
npm ci
npm test                         # Offline unit tests incl. official chain_id 1337 0x53 vector
cp .env.example .env             # Populate fresh A / B / C / WARMUP keys (never commit)
npm run status                   # Read-only activation & quota check
npm run verify                   # Dry-run boundary preview (0 gas spent)
npm run verify -- --broadcast    # Live boundary verification on Pharos Atlantic (688689)
npm run report                   # Regenerate evidence/FEE_ATTRIBUTION.md & evidence/BOUNDARY.md
npm run scan:secrets             # Verify zero private key leaks
```
