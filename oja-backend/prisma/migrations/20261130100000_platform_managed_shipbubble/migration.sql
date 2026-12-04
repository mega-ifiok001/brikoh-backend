-- Shipbubble is a platform integration. Per-merchant configuration is no
-- longer required; sender addresses come from each store's default branch,
-- while package/category defaults are held in backend environment secrets.
ALTER TABLE "ShipbubbleRateQuote"
  ALTER COLUMN "deliveryOptionId" DROP NOT NULL;

DROP TABLE "ShipbubbleStoreConfig";
