-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "stockAutoPush" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "stockAutoPushPlatforms" JSONB;

-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "stockPushedValue" INTEGER;
