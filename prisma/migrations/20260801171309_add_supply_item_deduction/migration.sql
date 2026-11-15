-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "supplyItemsAutoLink" BOOLEAN NOT NULL DEFAULT false;

-- AlterTable
ALTER TABLE "SupplyItem" ADD COLUMN     "productId" TEXT,
ADD COLUMN     "qtyPerShipment" INTEGER NOT NULL DEFAULT 0;

-- AddForeignKey
ALTER TABLE "SupplyItem" ADD CONSTRAINT "SupplyItem_productId_fkey" FOREIGN KEY ("productId") REFERENCES "Product"("id") ON DELETE SET NULL ON UPDATE CASCADE;
