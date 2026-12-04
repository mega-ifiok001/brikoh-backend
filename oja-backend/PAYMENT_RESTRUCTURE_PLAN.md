# Brikoh payment and settlement restructure

## Source and adopted decisions

The supplied `Brikoh_Proposed_Payment_and_Settlement_Model.docx` is treated as a proposed product model, not as an instruction to expose credentials, deploy migrations, or enable live payments. It proposes Flutterwave split payments, merchant subaccounts, separate payment and settlement states, a Brikoh subscription flow, refunds/disputes, reconciliation, and deferring withdrawable merchant wallets.

The following decisions were confirmed in this implementation conversation:

- Move new payment flows from Paystack to Flutterwave.
- Apply one global Brikoh commission; Brikoh absorbs Flutterwave processing fees.
- Set the initial global commission to 5% of each eligible order. Snapshot the rate and computed commission when the payment is initiated.
- Require verified merchant bank details and an active Flutterwave subaccount before enabling online checkout.
- Keep manual bank transfer optional.

The initial 5% rate is now an explicit user decision, not an assumption from the proposal. It should remain centrally configurable for future changes, with each payment retaining the rate and calculation that applied at initiation. Flutterwave underwriting/marketplace approval and production credentials are external launch gates.

## Financial invariants

1. An order being paid and a merchant payout being settled are distinct facts.
2. Amounts in the new payment ledger are integer minor units (kobo), never floating point.
3. Every payment, refund, reversal, and settlement operation has a stable idempotency/source reference and a unique database constraint.
4. A successful payment is accepted only after server-side verification of provider transaction ID, Brikoh transaction reference, expected amount, and currency.
5. Webhooks are authenticated, persisted for deduplication, and safe to process repeatedly. Provider notification alone never fulfills an order.
6. Journal postings are append-only and balanced. Fixes use compensating postings.
7. The provider's settlement cycle is tracked separately from charge success. Refund and dispute outcomes remain pending until confirmed by Flutterwave or reconciliation.
8. Existing Paystack history is preserved. Paystack creation is switched off for new payment flows during cutover, while old references/webhooks remain available for in-flight transactions and audit until reconciled.
9. Subscription billing uses Brikoh's platform account and is separate from merchant split payments.
10. Wallet withdrawal behavior is not used to represent direct-to-bank settlement. Historic wallet and payout records remain auditable during migration.

## Phases

### Phase 1 — additive financial foundation (implemented; migration pending)

- Add a provider-neutral marketplace payment attempt with unique transaction and idempotency references.
- Add append-only journal/posting records in integer minor units, with database checks for positive amounts, immutable history, and balanced journals.
- Keep existing Paystack order, subscription, webhook, wallet, and payout records intact.
- No new live payment behavior is enabled in this phase.

### Phase 2 — Flutterwave provider boundary and guarded configuration (implemented for marketplace checkout)

- Add a platform-owned Flutterwave provider adapter for hosted checkout, transaction verification, subaccount lifecycle, refunds, and settlement lookups.
- Validate credentials/configuration at startup; keep secrets in environment variables and out of merchant settings/API responses.
- Use locally persisted idempotency keys and unique references for v3 calls. Do not apply v4-only request headers to v3 endpoints.
- Feature-gate checkout until the global commission rate, production credentials, and account approval are present.

### Phase 3 — merchant bank verification and subaccount onboarding (implemented; sandbox/provider validation pending)

- Collect and validate bank details, create the subaccount, and persist provider account ID plus lifecycle state.
- Gate online checkout on verified/active state. Keep manual bank transfer as a separate option.
- Avoid storing unencrypted account credentials; define retention and masking before collecting live account data.

### Phase 4 — storefront and POS card checkout (implemented behind a disabled-by-default feature flag)

- Route new online/card payments through Brikoh's Flutterwave account and the merchant subaccount.
- Snapshot amount, currency, commission version, and allocation inputs at payment initiation.
- Fulfill inventory/order exactly once after authenticated notification plus transaction verification.
- Keep payment state and settlement state independent; record provider fees as Brikoh-borne costs.

### Phase 5 — refunds, disputes, and reconciliation (partially implemented)

- Model partial/full refunds, reversals, and disputes as separate idempotent operations and compensating ledger entries.
- Treat refund initiation as pending; mark complete only after provider confirmation.
- Reconcile provider transactions and settlement records against Brikoh references and journals; surface mismatches for operations.

### Phase 6 — subscriptions and Paystack cutover (not started)

- Move Brikoh subscription collections to the platform Flutterwave account as a separate flow.
- Stop new Paystack checkout/subscription creation, reconcile in-flight charges, and safely cancel/migrate recurring authorizations before removing Paystack handlers/credentials.
- Keep historical references and audit records queryable.

### Phase 7 — merchant reporting and launch

- Show gross sales, Brikoh commission, processing fees, merchant allocation, settlement status, refunds, and disputes with traceable source records.
- Roll out with sandbox/production separation, reconciliation monitoring, and an explicit operations runbook.
- Enable live marketplace payments only after Flutterwave and legal/compliance approval.

## Current implementation status

- The additive Prisma schema/migration, Flutterwave v3 adapter, merchant bank/subaccount onboarding, guarded storefront/POS checkout, verified marketplace webhook fulfillment, settlement status view, and scheduled settlement reconciliation are implemented in code.
- Merchant settlement reconciliation isolates failures by merchant and posts a balanced journal when Flutterwave confirms the subaccount settlement.
- The migration has **not** been applied to any database. Do not enable the marketplace flag until the migration is reviewed/applied and sandbox behavior (including split allocation and settlement payloads) is verified.
- Refund/chargeback provider operations, merchant debt balances and future-settlement offsets, and their operational review endpoints are outstanding. The chosen recovery policy is to record the merchant-funded portion as a receivable and offset it from future merchant allocations; Brikoh funds the customer refund and absorbs provider fees. Checkout should remain disabled until those offsets are implemented and verified.
- Flutterwave subscription billing and complete Paystack subscription cutover are outstanding. Existing subscription mandates cannot be assumed portable; customers may need to authorize a new Flutterwave recurring payment.
- The Swagger payment spec covers current marketplace checkout, merchant account, settlement, and webhook behavior. Remaining refund/debt/subscription docs must follow implementation.
- Legacy Paystack code remains for subscriptions and in-flight/historical transactions, so the provider replacement is not complete.

## Official Flutterwave references checked

- [Split Payments](https://developer.flutterwave.com/docs/split-payments)
- [Create a collection subaccount](https://developer.flutterwave.com/api/collection-subaccounts/create-a-sub-account)
- [Transaction verification](https://developer.flutterwave.com/v3.0.0/docs/transaction-verification)
- [Webhooks](https://developer.flutterwave.com/docs/webhooks)
- [Settlements](https://developer.flutterwave.com/docs/payment-operations/settlements)
- [Refunds](https://developer.flutterwave.com/docs/payment-operations/refunds)
- [Idempotency (v4 API)](https://developer.flutterwave.com/v4.0/docs/idempotency)
