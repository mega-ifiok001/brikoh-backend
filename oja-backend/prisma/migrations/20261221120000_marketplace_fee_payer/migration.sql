CREATE TYPE "MarketplaceFeePayer" AS ENUM ('MERCHANT', 'CUSTOMER');

ALTER TABLE "Store"
ADD COLUMN "marketplaceFeePayer" "MarketplaceFeePayer" NOT NULL DEFAULT 'MERCHANT';

ALTER TABLE "Order"
ADD COLUMN "brikohFee" DECIMAL(10,2) NOT NULL DEFAULT 0,
ADD COLUMN "brikohFeePayer" "MarketplaceFeePayer";

ALTER TABLE "MarketplacePayment"
ADD COLUMN "commissionPayer" "MarketplaceFeePayer" NOT NULL DEFAULT 'MERCHANT';
