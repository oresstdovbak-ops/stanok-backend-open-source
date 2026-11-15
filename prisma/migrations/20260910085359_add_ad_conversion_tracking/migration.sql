-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "adsActivationEventSentAt" TIMESTAMP(3),
ADD COLUMN     "adsClickIp" TEXT,
ADD COLUMN     "adsClickUserAgent" TEXT,
ADD COLUMN     "adsFbc" TEXT,
ADD COLUMN     "adsFbp" TEXT,
ADD COLUMN     "adsTtclid" TEXT;
