CREATE TABLE "MarketplaceDeal" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "supplierBusinessId" TEXT NOT NULL,
    "dropperBusinessId" TEXT NOT NULL,
    "productId" TEXT,
    "qty" INTEGER NOT NULL DEFAULT 1,
    "status" TEXT NOT NULL DEFAULT 'taken',
    "ttn" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "MarketplaceDeal_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "MarketplaceReview" (
    "id" TEXT NOT NULL,
    "dealId" TEXT NOT NULL,
    "fromBusinessId" TEXT NOT NULL,
    "toBusinessId" TEXT NOT NULL,
    "rating" INTEGER NOT NULL,
    "comment" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "MarketplaceReview_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MarketplaceReview_dealId_fromBusinessId_key" ON "MarketplaceReview"("dealId", "fromBusinessId");

ALTER TABLE "MarketplaceDeal" ADD CONSTRAINT "MarketplaceDeal_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "MarketplaceListing"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketplaceDeal" ADD CONSTRAINT "MarketplaceDeal_supplierBusinessId_fkey" FOREIGN KEY ("supplierBusinessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MarketplaceDeal" ADD CONSTRAINT "MarketplaceDeal_dropperBusinessId_fkey" FOREIGN KEY ("dropperBusinessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

ALTER TABLE "MarketplaceReview" ADD CONSTRAINT "MarketplaceReview_dealId_fkey" FOREIGN KEY ("dealId") REFERENCES "MarketplaceDeal"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketplaceReview" ADD CONSTRAINT "MarketplaceReview_fromBusinessId_fkey" FOREIGN KEY ("fromBusinessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MarketplaceReview" ADD CONSTRAINT "MarketplaceReview_toBusinessId_fkey" FOREIGN KEY ("toBusinessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
