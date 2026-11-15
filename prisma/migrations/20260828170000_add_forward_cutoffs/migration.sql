-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "notifyIncomingChatsViaTelegramEnabledAt" TIMESTAMP(3);

-- AlterTable
ALTER TABLE "Integration" ADD COLUMN     "connectedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP;
