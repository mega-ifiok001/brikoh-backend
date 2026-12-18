-- Preserve merchant pickup details on both fulfilment options and placed
-- orders. Historical payment attempts retain their original commission base.

ALTER TABLE "DeliveryOption"
    ADD COLUMN "pickupInstructions" VARCHAR(1000),
    ADD COLUMN "pickupHours" VARCHAR(200);

ALTER TABLE "Order"
    ADD COLUMN "pickupAddress" VARCHAR(500),
    ADD COLUMN "pickupInstructions" VARCHAR(1000),
    ADD COLUMN "pickupHours" VARCHAR(200);

ALTER TABLE "MarketplacePayment"
    ADD COLUMN "commissionableAmountMinor" BIGINT;

UPDATE "MarketplacePayment"
   SET "commissionableAmountMinor" = "amountMinor"
 WHERE "commissionableAmountMinor" IS NULL;

ALTER TABLE "MarketplacePayment"
    ALTER COLUMN "commissionableAmountMinor" SET NOT NULL,
    ADD CONSTRAINT "MarketplacePayment_commissionableAmountMinor_check"
      CHECK ("commissionableAmountMinor" >= 0 AND "commissionableAmountMinor" <= "amountMinor");
