-- CreateTable
CREATE TABLE "OlxOutreachContact" (
    "id" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "sellerUrl" TEXT NOT NULL,
    "nickname" TEXT,
    "note" TEXT,
    "contactedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OlxOutreachContact_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OlxOutreachContact_sellerId_key" ON "OlxOutreachContact"("sellerId");
