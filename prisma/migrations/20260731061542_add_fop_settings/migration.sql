-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "fopEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "fopFixedTaxMonthly" INTEGER,
ADD COLUMN     "fopGroup" TEXT,
ADD COLUMN     "fopTaxRate" DOUBLE PRECISION NOT NULL DEFAULT 5;
