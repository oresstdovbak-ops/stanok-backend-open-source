-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "notifyIncomingChatsViaTelegram" BOOLEAN NOT NULL DEFAULT false;

-- CreateTable
CREATE TABLE "TelegramChatRelay" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "telegramMessageId" TEXT NOT NULL,
    "chatId" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TelegramChatRelay_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "TelegramChatRelay_chatId_idx" ON "TelegramChatRelay"("chatId");

-- CreateIndex
CREATE UNIQUE INDEX "TelegramChatRelay_businessId_telegramMessageId_key" ON "TelegramChatRelay"("businessId", "telegramMessageId");

-- AddForeignKey
ALTER TABLE "TelegramChatRelay" ADD CONSTRAINT "TelegramChatRelay_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TelegramChatRelay" ADD CONSTRAINT "TelegramChatRelay_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "Chat"("id") ON DELETE CASCADE ON UPDATE CASCADE;
