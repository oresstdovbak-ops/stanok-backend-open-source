-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "aiAutopilotDropSources" JSONB,
ADD COLUMN     "aiBusinessInfo" TEXT,
ADD COLUMN     "notifyImportantViaJarvis" BOOLEAN NOT NULL DEFAULT true,
ADD COLUMN     "notifyImportantViaTelegram" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "ownerTelegramChatId" TEXT;
