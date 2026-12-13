---
name: gaslessloop-session-engine
description: Operational skill for autonomous AI agents running multi-step native 0x53 sponsored-transaction sessions on Pharos Atlantic (Chain ID 688689) via GaslessLoop. Extends the starter-kit pharos-sponsored-tx skill with the full session state machine (UNACTIVATED -> ACTIVE -> DEGRADED -> EXHAUSTED -> FALLBACK_* -> RECOVERED), quota exhaustion fallback strategies, Account B isolation guardrails, RPC throttling, and reproducible 3-layer fee-attribution evidence generation.
---

# GaslessLoop Agent Skill — Session State Machine, Fallback & Evidence

> Builds on top of `starter-kit/skills/pharos-sponsored-tx/SKILL.md` (which covers low-level `0x53` RLP encoding, `willPay`, and payer operations). Use this skill when operating a **continuous gasless agent loop** that must survive quota depletion, avoid sender gas burn on sponsor declines, and emit verifiable fee-attribution reports.

## 1. Session State Machine

Every autonomous agent session on Pharos Atlantic (`chainId 688689`, token `PROS`) follows eight explicit states:

```text
UNACTIVATED ──(activate once)──► ACTIVE ──(quota ≤ 25% or < 2× reserve)──► DEGRADED
                                   │                                           │
                                   └────────────(quota < reserve)──────────────┤
                                                                               ▼
                                                                          EXHAUSTED
                                                                     ┌─────────┼─────────┐
                                                                     ▼         ▼         ▼
                                                            FALLBACK_SELF_PAID  FALLBACK_QUEUED  FALLBACK_ABORTED
                                                                     └─────────┼─────────┘
                                                                               ▼ (epoch reset / top-up / payer switch)
                                                                           RECOVERED ──► ACTIVE
```

### Mandatory Pre-Broadcast Rule (Why Preflight Is Non-Negotiable on Atlantic v0.19.0)

On Pharos Atlantic v0.19.0, a sponsor decline does **not** drop the transaction: it is **included with `status = 0x0`**, increments the sender's nonce, and **charges the sender gas**. Therefore an autonomous agent MUST:

1. Check activation (`eth_getProof` + `eth_getTransactionCount` + `eth_getBalance`) before sending `0x53`.
2. Size gas using `ceil(eth_estimateGas * 1.20)` while passing `ChallengeSponsor.maxGasLimitPerTx()` as `gas` ceiling when targeting `ChallengeSponsor`.
3. Run `preflightSponsor()` (`SponsorRegistry` exit/cap check + `checkPayment` / `allowanceOf` + `eth_call` to `willPay(ctx)` from the real sender).
4. Intercept `QUOTA_EXHAUSTED` **before broadcast** and transition to `EXHAUSTED → FALLBACK_*` instead of letting a declined `0x53` burn sender gas.

## 2. Choosing a Fallback Strategy

| Strategy | State | When an Agent Should Pick It | Trade-off |
| :--- | :--- | :--- | :--- |
| `queue` | `FALLBACK_QUEUED` | Non-urgent batch work waiting for `FaucetSponsor` 24h epoch reset or `ChallengeSponsor` top-up | Zero sender gas spent; automatically drained via `session.recover({ drainQueue: true })` |
| `self-paid` | `FALLBACK_SELF_PAID` | Latency-critical state updates where the agent wallet holds fallback `PROS` | Switches to standard EIP-1559 `0x02`; sender pays `gasUsed × effectiveGasPrice` |
| `abort` | `FALLBACK_ABORTED` | Strict zero-gas agents or untrusted/tampered calls | Zero gas spent, zero nonce consumed; alerts operator |

## 3. Target Revert vs Sponsor Decline (Do Not Confuse Them)

| Receipt Signal | Cause | Who Paid Gas? | Quota Impact | Agent Action |
| :--- | :--- | :--- | :--- | :--- |
| `type=0x53`, `status=0x0`, `senderDelta=0`, `QuotaReserved` log present | **Target reverted** after `willPay` returned `true` | **Sponsor** (`Payer`) | **Quota STILL burned** (expected protocol behavior) | Fix target calldata; do NOT retry blindly or you will drain quota |
| `type=0x53`, `status=0x0`, `senderDelta = -gasUsed*price`, no approval log | **Sponsor declined** at execution | **Sender** | Quota untouched | Transition to `EXHAUSTED` → invoke fallback strategy |

## 4. Operational Guardrails

- **Dry-run by default:** Never broadcast unless `--broadcast` is explicitly passed.
- **Control Account B Hard-Block:** Never run negative, tamper, spoof, or `run(0)` revert probes from Account B. `GaslessSession` throws a hard error if `accountSlot === 'B'` receives any negative probe.
- **RPC Rate Limit:** Public RPC `https://atlantic.dplabs-internal.com` enforces `500 req / 5 min` and `64 pending tx / sender`. Keep `GASLESSLOOP_RPC_THROTTLE_MS >= 650` and check `rpc.checkPendingCap()` before every broadcast.
- **Spec Note on EOA `payer_digest`:** Use the canonical 6-field EIP digest (`[chain_id, sender, nonce, max_prio, max_fee, gas_limit]`, matching the official `chain_id 1337` test vector) by default. Do not conflate it with the 9-field illustration in starter-kit notes.

## 5. Evidence & Verification Mode

To produce auditable submission artifacts without leaking secrets:

```bash
npm test                         # Offline unit tests + official 0x53 test vector
npm run verify                   # Dry-run boundaries A, B, and C (0 gas)
npm run verify -- --broadcast    # Live boundary proofs on Pharos Atlantic (688689)
npm run report                   # Generates evidence/FEE_ATTRIBUTION.md & evidence/BOUNDARY.md
npm run scan:secrets             # Must pass with 0 findings before packaging
```

Always separate **expected protocol behavior** (e.g., revert burning quota, decline charging sender) from **actual discrepancies** in every generated report.
