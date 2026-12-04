-- Additive payment-domain foundation for the Flutterwave marketplace flow.
-- Legacy Paystack and wallet records are intentionally left in place for
-- in-flight transaction handling and audit history during staged cutover.

CREATE TYPE "MarketplacePaymentStatus" AS ENUM (
    'PENDING',
    'SUCCEEDED',
    'FAILED',
    'EXPIRED',
    'REFUND_PENDING',
    'PARTIALLY_REFUNDED',
    'REFUNDED',
    'DISPUTED',
    'REVERSED'
);
CREATE TYPE "MerchantSettlementStatus" AS ENUM (
    'NOT_STARTED',
    'PENDING',
    'PARTIALLY_SETTLED',
    'SETTLED',
    'FAILED',
    'UNKNOWN'
);

CREATE TYPE "LedgerDirection" AS ENUM ('DEBIT', 'CREDIT');
CREATE TYPE "MerchantPaymentAccountStatus" AS ENUM ('CREATING', 'ACTIVE', 'FAILED', 'UNKNOWN', 'SUSPENDED');

CREATE TABLE "MarketplacePayment" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "orderId" UUID NOT NULL,
    "provider" TEXT NOT NULL,
    "idempotencyKey" VARCHAR(128) NOT NULL,
    "requestHash" CHAR(64) NOT NULL,
    "txReference" VARCHAR(128) NOT NULL,
    "providerTransactionId" VARCHAR(128),
    "amountMinor" BIGINT NOT NULL,
    "commissionBasisPoints" INTEGER NOT NULL,
    "commissionMinor" BIGINT NOT NULL,
    "providerFeeMinor" BIGINT,
    "currency" CHAR(3) NOT NULL DEFAULT 'NGN',
    "status" "MarketplacePaymentStatus" NOT NULL DEFAULT 'PENDING',
    "settlementStatus" "MerchantSettlementStatus" NOT NULL DEFAULT 'NOT_STARTED',
    "checkoutUrl" VARCHAR(2048),
    "flutterwaveSettlementId" VARCHAR(128),
    "verifiedAt" TIMESTAMPTZ(3),
    "settledAt" TIMESTAMPTZ(3),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "MarketplacePayment_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "MarketplacePayment_amountMinor_positive" CHECK ("amountMinor" > 0),
    CONSTRAINT "MarketplacePayment_commissionBasisPoints_check" CHECK ("commissionBasisPoints" >= 0 AND "commissionBasisPoints" <= 10000),
    CONSTRAINT "MarketplacePayment_commissionMinor_check" CHECK ("commissionMinor" >= 0 AND "commissionMinor" <= "amountMinor"),
    CONSTRAINT "MarketplacePayment_providerFeeMinor_check" CHECK ("providerFeeMinor" IS NULL OR "providerFeeMinor" >= 0)
);

CREATE TABLE "PaymentJournal" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "sourceType" VARCHAR(40) NOT NULL,
    "sourceId" VARCHAR(128) NOT NULL,
    "currency" CHAR(3) NOT NULL DEFAULT 'NGN',
    "postedAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentJournal_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MerchantPaymentAccount" (
    "id" UUID NOT NULL,
    "storeId" UUID NOT NULL,
    "status" "MerchantPaymentAccountStatus" NOT NULL DEFAULT 'CREATING',
    "bankCode" VARCHAR(32) NOT NULL,
    "bankName" VARCHAR(120) NOT NULL,
    "accountName" VARCHAR(160) NOT NULL,
    "accountNumberEncrypted" TEXT NOT NULL,
    "accountNumberLast4" CHAR(4) NOT NULL,
    "flutterwaveSubaccountId" VARCHAR(128),
    "verifiedAt" TIMESTAMPTZ(3),
    "activatedAt" TIMESTAMPTZ(3),
    "lastErrorCode" VARCHAR(64),
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMPTZ(3) NOT NULL,
    CONSTRAINT "MerchantPaymentAccount_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "PaymentPosting" (
    "id" UUID NOT NULL,
    "journalId" UUID NOT NULL,
    "accountCode" VARCHAR(64) NOT NULL,
    "direction" "LedgerDirection" NOT NULL,
    "amountMinor" BIGINT NOT NULL,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "PaymentPosting_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "PaymentPosting_amountMinor_positive" CHECK ("amountMinor" > 0)
);

CREATE UNIQUE INDEX "MarketplacePayment_txReference_key" ON "MarketplacePayment"("txReference");
CREATE UNIQUE INDEX "MarketplacePayment_providerTransactionId_key" ON "MarketplacePayment"("providerTransactionId");
CREATE UNIQUE INDEX "MarketplacePayment_storeId_idempotencyKey_key" ON "MarketplacePayment"("storeId", "idempotencyKey");
CREATE INDEX "MarketplacePayment_storeId_status_createdAt_idx" ON "MarketplacePayment"("storeId", "status", "createdAt");
CREATE INDEX "MarketplacePayment_orderId_createdAt_idx" ON "MarketplacePayment"("orderId", "createdAt");

CREATE UNIQUE INDEX "PaymentJournal_sourceType_sourceId_key" ON "PaymentJournal"("sourceType", "sourceId");
CREATE INDEX "PaymentJournal_storeId_postedAt_idx" ON "PaymentJournal"("storeId", "postedAt");
CREATE UNIQUE INDEX "MerchantPaymentAccount_storeId_key" ON "MerchantPaymentAccount"("storeId");
CREATE UNIQUE INDEX "MerchantPaymentAccount_flutterwaveSubaccountId_key" ON "MerchantPaymentAccount"("flutterwaveSubaccountId");
CREATE INDEX "MerchantPaymentAccount_status_updatedAt_idx" ON "MerchantPaymentAccount"("status", "updatedAt");
CREATE INDEX "PaymentPosting_journalId_idx" ON "PaymentPosting"("journalId");
CREATE INDEX "PaymentPosting_accountCode_createdAt_idx" ON "PaymentPosting"("accountCode", "createdAt");

ALTER TABLE "MarketplacePayment"
    ADD CONSTRAINT "MarketplacePayment_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MarketplacePayment"
    ADD CONSTRAINT "MarketplacePayment_orderId_fkey"
    FOREIGN KEY ("orderId") REFERENCES "Order"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentJournal"
    ADD CONSTRAINT "PaymentJournal_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MerchantPaymentAccount"
    ADD CONSTRAINT "MerchantPaymentAccount_storeId_fkey"
    FOREIGN KEY ("storeId") REFERENCES "Store"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "PaymentPosting"
    ADD CONSTRAINT "PaymentPosting_journalId_fkey"
    FOREIGN KEY ("journalId") REFERENCES "PaymentJournal"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Journals and postings are financial audit records: corrections are new
-- compensating entries, never edits or deletes.
CREATE FUNCTION "reject_payment_ledger_mutation"() RETURNS TRIGGER AS $$
BEGIN
    RAISE EXCEPTION '% is append-only: updates and deletes are not allowed', TG_TABLE_NAME;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER "payment_journal_append_only"
    BEFORE UPDATE OR DELETE ON "PaymentJournal"
    FOR EACH ROW EXECUTE FUNCTION "reject_payment_ledger_mutation"();
CREATE TRIGGER "payment_posting_append_only"
    BEFORE UPDATE OR DELETE ON "PaymentPosting"
    FOR EACH ROW EXECUTE FUNCTION "reject_payment_ledger_mutation"();

-- Every committed journal must contain at least two postings and balance
-- across debit/credit minor-unit totals. Deferred checks let the application
-- insert the journal and all postings atomically in any order.
CREATE FUNCTION "assert_payment_journal_balanced"() RETURNS TRIGGER AS $$
DECLARE
    target_journal_id UUID;
    posting_count BIGINT;
    debit_total NUMERIC;
    credit_total NUMERIC;
BEGIN
    IF TG_TABLE_NAME = 'PaymentJournal' THEN
        target_journal_id := NEW."id";
    ELSE
        target_journal_id := NEW."journalId";
    END IF;

    SELECT COUNT(*),
           COALESCE(SUM(CASE WHEN "direction" = 'DEBIT' THEN "amountMinor" ELSE 0 END), 0),
           COALESCE(SUM(CASE WHEN "direction" = 'CREDIT' THEN "amountMinor" ELSE 0 END), 0)
      INTO posting_count, debit_total, credit_total
      FROM "PaymentPosting"
     WHERE "journalId" = target_journal_id;

    IF posting_count < 2 OR debit_total <> credit_total THEN
        RAISE EXCEPTION 'PaymentJournal % must have at least two balanced postings', target_journal_id;
    END IF;
    RETURN NULL;
END;
$$ LANGUAGE plpgsql;

CREATE CONSTRAINT TRIGGER "payment_journal_balanced_on_create"
    AFTER INSERT ON "PaymentJournal"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION "assert_payment_journal_balanced"();
CREATE CONSTRAINT TRIGGER "payment_postings_balanced_on_insert"
    AFTER INSERT ON "PaymentPosting"
    DEFERRABLE INITIALLY DEFERRED
    FOR EACH ROW EXECUTE FUNCTION "assert_payment_journal_balanced"();
