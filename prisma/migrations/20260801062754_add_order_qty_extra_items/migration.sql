-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "extraItems" JSONB,
ADD COLUMN     "qty" INTEGER NOT NULL DEFAULT 1;
