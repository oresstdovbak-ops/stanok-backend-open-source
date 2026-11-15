-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "returnTtn" TEXT,
ADD COLUMN     "stockOnCreate" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "stockReturnedAt" TIMESTAMP(3);
