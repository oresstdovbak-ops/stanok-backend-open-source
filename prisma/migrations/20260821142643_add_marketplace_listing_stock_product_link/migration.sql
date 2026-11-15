-- AlterTable
ALTER TABLE "MarketplaceListing" ADD COLUMN     "stockProductId" TEXT;

-- AddForeignKey
ALTER TABLE "MarketplaceListing" ADD CONSTRAINT "MarketplaceListing_stockProductId_fkey" FOREIGN KEY ("stockProductId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;
