-- CreateTable
CREATE TABLE "MarketplaceConversationHidden" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "otherBusinessId" TEXT NOT NULL,
    "hiddenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MarketplaceConversationHidden_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "MarketplaceConversationHidden_businessId_listingId_otherBus_key" ON "MarketplaceConversationHidden"("businessId", "listingId", "otherBusinessId");
