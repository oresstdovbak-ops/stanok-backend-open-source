-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "article" TEXT;
ALTER TABLE "Product" ADD COLUMN     "isPlaceholder" BOOLEAN NOT NULL DEFAULT false;
