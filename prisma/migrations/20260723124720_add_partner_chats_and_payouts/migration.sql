-- AlterTable
ALTER TABLE "Chat" ADD COLUMN     "aiNote" TEXT,
ADD COLUMN     "category" TEXT NOT NULL DEFAULT 'client';

-- AlterTable
ALTER TABLE "Order" ADD COLUMN     "payoutAmount" INTEGER,
ADD COLUMN     "payoutStatus" TEXT NOT NULL DEFAULT 'pending';
