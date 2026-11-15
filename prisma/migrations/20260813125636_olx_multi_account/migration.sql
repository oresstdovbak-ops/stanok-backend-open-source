-- DropIndex
DROP INDEX "Integration_businessId_type_key";

-- AlterTable
ALTER TABLE "Chat" ADD COLUMN     "integrationId" TEXT;

-- AlterTable
ALTER TABLE "Integration" ADD COLUMN     "accountKey" TEXT NOT NULL DEFAULT 'default',
ADD COLUMN     "label" TEXT;

-- CreateIndex
CREATE INDEX "Chat_integrationId_idx" ON "Chat"("integrationId");

-- CreateIndex
CREATE UNIQUE INDEX "Integration_businessId_type_accountKey_key" ON "Integration"("businessId", "type", "accountKey");

-- AddForeignKey
ALTER TABLE "Chat" ADD CONSTRAINT "Chat_integrationId_fkey" FOREIGN KEY ("integrationId") REFERENCES "Integration"("id") ON DELETE SET NULL ON UPDATE CASCADE;

