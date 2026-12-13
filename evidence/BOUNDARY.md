# GaslessLoop — Boundary Verification Report

- **Generated:** 2026-12-13T09:08:07.439Z
- **Network:** Pharos Atlantic Testnet (Chain ID `688689`)
- **Secret Scan:** PASSED (0 keys leaked)

## Summary Matrix

| ID | Boundary | Category | Mode | Verdict | Evidence File |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `boundary-c-exhaustion` | Boundary C — Mid-Session Quota Exhaustion, Fallback & Recovery | `C-SessionExhaustion` | `dry-run` | PASS | `evidence/boundary-c-exhaustion.json` |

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
