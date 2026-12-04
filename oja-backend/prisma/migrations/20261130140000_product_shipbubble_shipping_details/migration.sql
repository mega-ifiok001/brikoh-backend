ALTER TABLE "Product"
  ADD COLUMN "shipbubbleCategoryId" INTEGER,
  ADD COLUMN "shipbubbleBoxSizeId" INTEGER;

ALTER TABLE "Order"
  ALTER COLUMN "shipbubblePackageSize" TYPE VARCHAR(100);

ALTER TABLE "ShipbubbleRateQuote"
  ALTER COLUMN "packageSize" TYPE VARCHAR(100),
  ALTER COLUMN "packageSize" DROP DEFAULT;
