-- CreateTable
CREATE TABLE "ProductMatchCorrection" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "chatId" TEXT,
    "transcriptExcerpt" TEXT NOT NULL,
    "aiGuessProductId" TEXT,
    "aiGuessProductName" TEXT,
    "correctProductId" TEXT NOT NULL,
    "correctProductName" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProductMatchCorrection_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "ProductMatchCorrection_businessId_createdAt_idx" ON "ProductMatchCorrection"("businessId", "createdAt");

-- AddForeignKey
ALTER TABLE "ProductMatchCorrection" ADD CONSTRAINT "ProductMatchCorrection_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
