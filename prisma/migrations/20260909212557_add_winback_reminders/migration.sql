-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "winbackStage" INTEGER NOT NULL DEFAULT 0,
ADD COLUMN     "winbackLastSentAt" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "WinbackFlag" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "stage" INTEGER NOT NULL,
    "daysInactive" INTEGER NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "resolvedAt" TIMESTAMP(3),

    CONSTRAINT "WinbackFlag_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "WinbackFlag_businessId_idx" ON "WinbackFlag"("businessId");

-- AddForeignKey
ALTER TABLE "WinbackFlag" ADD CONSTRAINT "WinbackFlag_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
