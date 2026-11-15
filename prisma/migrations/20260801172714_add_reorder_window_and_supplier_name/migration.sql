-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "reorderWindowDays" INTEGER NOT NULL DEFAULT 30;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "supplierName" TEXT;
