-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "externalIds" JSONB;

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "externalSource" TEXT,
ADD COLUMN     "externalOrderId" TEXT;

-- CreateIndex
CREATE UNIQUE INDEX "Order_businessId_externalSource_externalOrderId_key" ON "Order"("businessId", "externalSource", "externalOrderId");
