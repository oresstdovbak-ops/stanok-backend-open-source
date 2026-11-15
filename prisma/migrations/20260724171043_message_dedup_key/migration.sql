ALTER TABLE "Message" ADD COLUMN "externalMessageId" TEXT;

CREATE UNIQUE INDEX "Message_chatId_externalMessageId_key" ON "Message"("chatId", "externalMessageId");
