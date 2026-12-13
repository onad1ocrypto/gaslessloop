# GaslessLoop — Fee Attribution Report

- **Generated:** 2026-12-13T10:00:17.146Z
- **Network:** Pharos Atlantic Testnet (Chain ID `688689`, token `PROS`)
- **Secret Scan:** PASSED (42 files scanned, 0 leaks)
- **Attribution Methodology:** Per-transaction `0x53` envelope + receipt `gasUsed × effectiveGasPrice` + sender balance delta + decoded Payer policy logs (`QuotaReserved` / `FaucetSponsor` / `TargetedSponsor`) + pinned `remainingBudgetWei` reads. Shared Vault balance deltas are **never** used as standalone attribution proof.

## Protocol Fee Semantics (Expected Behavior)

| Case | Tx Type | Receipt Status | Sender Balance Delta | Sponsor Quota / Vault | Classification |
| :--- | :--- | :--- | :--- | :--- | :--- |
| Approved & target succeeds | `0x53` | `0x1` (Success) | `0 PROS` | Reserves `gasLimit × maxFee`, settles `gasUsed × effectiveGasPrice` | `SPONSORED_EXECUTION_SUCCESS` |
| Approved & target **reverts** | `0x53` | `0x0` (Reverted) | `0 PROS` (nonce++) | **Quota still burned**; payer still pays actual gas | `SPONSORED_EXECUTION_REVERTED` |
| Sponsor **declines** at execution | `0x53` | `0x0` (Reverted) | `-actualGasFee` (**sender pays**) | Quota & vault untouched | `SPONSOR_DECLINED_AT_EXECUTION` |
| Direct / fallback self-paid tx | `0x02` | `0x1` / `0x0` | `-actualGasFee` (**sender pays**) | Sponsor untouched | `SELF_PAID_STANDARD_TX` |

## Confirmed On-Chain Transactions (Step 2 Baseline + Verification)

**Evidence tiers:** `VERIFIED` (confirmed receipt + closed sender balance equation + direct approval log or standard `0x02` settlement) · `INFERRED` (confirmed receipt + closed sender balance equation, with sponsor decline inferred from absence of approval log and unchanged quota because public RPC disables `debug_traceTransaction`) · `UNOBSERVABLE` (node omitted receipt or historical balance data).

| Step / Boundary | Type | Status | Sender | Actual Fee | Sender Delta | Fee Bearer | Classification | Evidence Tier | Explorer |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `gaslessloop-boundary-a/cSpoof` | `0x53` | REVERTED (0x0) | `0x35824E15…ACb8` | `0.00002912 PROS` | `-0.00002912 PROS` | Sender (0x35824E159FA56847C75C6C8d7B986Af557e2ACb8) | `SPONSOR_DECLINED_AT_EXECUTION` | `INFERRED` | [0x7028cc0d58…](https://atlantic.pharosscan.xyz/tx/0x7028cc0d58d961ee56edb401d24a0ed8fbb82bd87e0a3d085f508f22e87edafb) |
| `gaslessloop-boundary-a/aTamperValue` | `0x53` | REVERTED (0x0) | `0xE6042E6d…94f8` | `0.000027399 PROS` | `-0.000027399 PROS` | Sender (0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8) | `SPONSOR_DECLINED_AT_EXECUTION` | `INFERRED` | [0xae9755fad6…](https://atlantic.pharosscan.xyz/tx/0xae9755fad61b7471d18444f3bc758d4134fd7452a4e0c22bc12e7a57589f24b1) |
| `gaslessloop-boundary-a/bControl` | `0x53` | SUCCESS (0x1) | `0xFFB82378…f1D0` | `0.000034266 PROS` | `0.0 PROS` | Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry | `SPONSORED_EXECUTION_SUCCESS` | `VERIFIED` | [0x934d81e3dc…](https://atlantic.pharosscan.xyz/tx/0x934d81e3dc5f8e005efbbe24d74830498a12b6e1dc94be0d9e767968cbf22095) |
| `gaslessloop-boundary-b/aRevert` | `0x53` | REVERTED (0x0) | `0xE6042E6d…94f8` | `0.000034233 PROS` | `0.0 PROS` | Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry | `SPONSORED_EXECUTION_REVERTED` | `VERIFIED` | [0x14b72e725b…](https://atlantic.pharosscan.xyz/tx/0x14b72e725b948199ba9d47990bfb0c76ef55fd79eea52d468b3cac82a8e26c9c) |
| `gaslessloop-boundary-b/aDirectWillPay` | `0x2` | SUCCESS (0x1) | `0xE6042E6d…94f8` | `0.00002995 PROS` | `-0.00002995 PROS` | Sender (0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8) | `SELF_PAID_STANDARD_TX` | `VERIFIED` | [0x01dab207e1…](https://atlantic.pharosscan.xyz/tx/0x01dab207e16f001e164cccc3e620689f4c4752e6eb815e90669211001a570b0e) |
| `challenge-01-isolation/cSpoofAttempt` | `0x53` | REVERTED (0x0) | `0x35824E15…ACb8` | `0.00002912 PROS` | `-0.00002912 PROS` | Sender (0x35824E159FA56847C75C6C8d7B986Af557e2ACb8) | `SPONSOR_DECLINED_AT_EXECUTION` | `INFERRED` | [0xf573feb835…](https://atlantic.pharosscan.xyz/tx/0xf573feb835b760f9afa3e8da60ada0bfcacca7ae1d0d5c34861ec4024b190f25) |
| `challenge-01-isolation/aTamperAttempt` | `0x53` | REVERTED (0x0) | `0xE6042E6d…94f8` | `0.000027399 PROS` | `-0.000027399 PROS` | Sender (0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8) | `SPONSOR_DECLINED_AT_EXECUTION` | `INFERRED` | [0x41a356371a…](https://atlantic.pharosscan.xyz/tx/0x41a356371af53ce282bbf005c757ed8e452646f779499c3260e7de93d4c2b7ee) |
| `challenge-02-ledger-forensics/aRevertStep` | `0x53` | REVERTED (0x0) | `0xE6042E6d…94f8` | `0.000034233 PROS` | `0.0 PROS` | Payer (0xfa219F1493D5ee63cEbC266327E40F0A299D431B) via SponsorRegistry | `SPONSORED_EXECUTION_REVERTED` | `VERIFIED` | [0xccc99d5fe7…](https://atlantic.pharosscan.xyz/tx/0xccc99d5fe70d1e97fc3d93714dbb7675da0469cff7648faed470fd553021a999) |
| `challenge-02-ledger-forensics/aDirectWillPayStep` | `0x2` | SUCCESS (0x1) | `0xE6042E6d…94f8` | `0.00002995 PROS` | `-0.00002995 PROS` | Sender (0xE6042E6d8188d0655dd38A43c66Fa24cbBb494f8) | `SELF_PAID_STANDARD_TX` | `VERIFIED` | [0x132e6afaf8…](https://atlantic.pharosscan.xyz/tx/0x132e6afaf801d70342dc94e1f4ea42c468a1be87d2e49130da53147aada60850) |

## Discrepancy vs Expected Protocol Behavior

- **Expected protocol behavior confirmed:** Target revert under an approved `0x53` call consumes quota and charges the sponsor while keeping sender balance delta at `0 PROS`; sponsor decline on Atlantic v0.19.0 still includes the tx with status `0x0` and charges the sender without touching sponsor quota.
- **Spec note (documentation discrepancy only):** `PharosNetwork/pharos-proposal` specifies a 6-field EOA `payer_digest` (`[chain_id, sender, nonce, max_prio, max_fee, gas_limit]`, matching the official `chain_id=1337` test vector), whereas `starter-kit/skills/pharos-sponsored-tx/SKILL.md` illustrates a 9-field EOA digest including `(to, value, data)`. GaslessLoop implements the canonical 6-field EIP digest by default and exposes the 9-field helper explicitly for transparency.
- **Decline-inclusion discrepancy (spec vs kit):** When the sponsor declines, the transaction is still included on-chain with status `0x0` and the **sender pays** its gas (observed: `0xb74a0355…`, `0x7028cc0d…`, `0xae9755fa…`, `0xf573feb8…`). The starter-kit README documents this as normal ("A sponsor decline normally appears as an included, failed receipt"), and the challenge rules state that "a rejected transaction that is included on-chain may charge gas to the sender". However, the normative spec (`PharosNetwork/pharos-proposal`, `proposals/sponsored_transaction.md`) states: "A transaction that fails a funding check or payer authorization is invalid and MUST NOT be included in a valid block. Validation of an invalid transaction MUST NOT commit state changes, logs, refunds, nonce increments, or fee charges." We therefore record this as **expected per kit and challenge rules, discrepancy vs proposal** — a spec-vs-implementation documentation divergence, not a vulnerability claim.
