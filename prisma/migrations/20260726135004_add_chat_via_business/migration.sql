-- DropIndex
DROP INDEX "MarketplaceListing_businessId_idx";

-- DropIndex
DROP INDEX "MarketplaceMessage_fromBusinessId_idx";

-- DropIndex
DROP INDEX "MarketplaceMessage_listingId_idx";

-- DropIndex
DROP INDEX "MarketplaceMessage_toBusinessId_idx";

-- DropIndex
DROP INDEX "Order_businessId_idx";

-- DropIndex
DROP INDEX "Product_businessId_idx";

-- DropIndex
DROP INDEX "Transaction_businessId_idx";

-- AlterTable
ALTER TABLE "Chat" ADD COLUMN     "viaBusiness" BOOLEAN NOT NULL DEFAULT false;
