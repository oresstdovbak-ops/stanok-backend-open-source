-- AlterTable
ALTER TABLE "Product" ADD COLUMN     "wholesaleTiers" JSONB;

-- AlterTable
ALTER TABLE "Transaction" ADD COLUMN     "chatId" TEXT;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_chatId_fkey" FOREIGN KEY ("chatId") REFERENCES "Chat"("id") ON DELETE SET NULL ON UPDATE CASCADE;
