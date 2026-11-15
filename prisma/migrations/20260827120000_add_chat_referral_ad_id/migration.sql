-- AlterTable
ALTER TABLE "Chat" ADD COLUMN     "referralAdId" TEXT,
ADD COLUMN     "referralRef" TEXT;

-- CreateIndex
CREATE INDEX "Chat_businessId_referralAdId_idx" ON "Chat"("businessId", "referralAdId");
