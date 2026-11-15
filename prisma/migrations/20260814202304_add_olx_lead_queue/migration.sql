-- CreateTable
CREATE TABLE "OlxLead" (
    "id" TEXT NOT NULL,
    "sellerId" TEXT NOT NULL,
    "sellerUrl" TEXT NOT NULL,
    "nickname" TEXT,
    "adTitle" TEXT,
    "category" TEXT,
    "draftMessage" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "foundAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "OlxLead_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "OlxLead_sellerId_key" ON "OlxLead"("sellerId");
