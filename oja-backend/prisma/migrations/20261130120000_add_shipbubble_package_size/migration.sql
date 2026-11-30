ALTER TABLE "Order"
  ADD COLUMN "shipbubblePackageSize" VARCHAR(10);

ALTER TABLE "ShipbubbleRateQuote"
  ADD COLUMN "packageSize" VARCHAR(10) NOT NULL DEFAULT 'MEDIUM';