-- Мультитенантність: додаємо Business і привʼязуємо існуючі дані до одного
-- "дефолтного" бізнесу (це поточний власник), щоб нічого не зламати.

CREATE TABLE "Business" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "passwordHash" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "Business_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "Business_email_key" ON "Business"("email");

-- Дефолтний бізнес для всіх існуючих даних. passwordHash заповниться реальним
-- хешем окремим скриптом одразу після міграції.
INSERT INTO "Business" ("id", "name", "email", "passwordHash")
VALUES ('business_stanok_default', 'Stanok CRM (мій бізнес)', 'oresstdovbak@gmail.com', 'PENDING');

-- Product
ALTER TABLE "Product" ADD COLUMN "businessId" TEXT;
ALTER TABLE "Product" ADD COLUMN "sourceListingId" TEXT;
UPDATE "Product" SET "businessId" = 'business_stanok_default' WHERE "businessId" IS NULL;
ALTER TABLE "Product" ALTER COLUMN "businessId" SET NOT NULL;
ALTER TABLE "Product" ADD CONSTRAINT "Product_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "Product_businessId_idx" ON "Product"("businessId");

-- Chat
ALTER TABLE "Chat" ADD COLUMN "businessId" TEXT;
UPDATE "Chat" SET "businessId" = 'business_stanok_default' WHERE "businessId" IS NULL;
ALTER TABLE "Chat" ALTER COLUMN "businessId" SET NOT NULL;
ALTER TABLE "Chat" ADD CONSTRAINT "Chat_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
DROP INDEX "Chat_source_externalId_key";
CREATE UNIQUE INDEX "Chat_businessId_source_externalId_key" ON "Chat"("businessId", "source", "externalId");

-- Order
ALTER TABLE "Order" ADD COLUMN "businessId" TEXT;
UPDATE "Order" SET "businessId" = 'business_stanok_default' WHERE "businessId" IS NULL;
ALTER TABLE "Order" ALTER COLUMN "businessId" SET NOT NULL;
ALTER TABLE "Order" ADD CONSTRAINT "Order_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
CREATE INDEX "Order_businessId_idx" ON "Order"("businessId");

-- Integration
ALTER TABLE "Integration" ADD COLUMN "businessId" TEXT;
UPDATE "Integration" SET "businessId" = 'business_stanok_default' WHERE "businessId" IS NULL;
ALTER TABLE "Integration" ALTER COLUMN "businessId" SET NOT NULL;
ALTER TABLE "Integration" ADD CONSTRAINT "Integration_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
DROP INDEX "Integration_type_key";
CREATE UNIQUE INDEX "Integration_businessId_type_key" ON "Integration"("businessId", "type");

-- Маркетплейс
CREATE TABLE "MarketplaceListing" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "wholesalePrice" INTEGER NOT NULL,
    "suggestedPrice" INTEGER,
    "qtyAvailable" INTEGER NOT NULL DEFAULT 0,
    "active" BOOLEAN NOT NULL DEFAULT true,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketplaceListing_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MarketplaceListing_businessId_idx" ON "MarketplaceListing"("businessId");
ALTER TABLE "MarketplaceListing" ADD CONSTRAINT "MarketplaceListing_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "Product" ADD CONSTRAINT "Product_sourceListingId_fkey" FOREIGN KEY ("sourceListingId") REFERENCES "MarketplaceListing"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE TABLE "MarketplaceMessage" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "fromBusinessId" TEXT NOT NULL,
    "toBusinessId" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    CONSTRAINT "MarketplaceMessage_pkey" PRIMARY KEY ("id")
);

CREATE INDEX "MarketplaceMessage_listingId_idx" ON "MarketplaceMessage"("listingId");
CREATE INDEX "MarketplaceMessage_fromBusinessId_idx" ON "MarketplaceMessage"("fromBusinessId");
CREATE INDEX "MarketplaceMessage_toBusinessId_idx" ON "MarketplaceMessage"("toBusinessId");
ALTER TABLE "MarketplaceMessage" ADD CONSTRAINT "MarketplaceMessage_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "MarketplaceListing"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "MarketplaceMessage" ADD CONSTRAINT "MarketplaceMessage_fromBusinessId_fkey" FOREIGN KEY ("fromBusinessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "MarketplaceMessage" ADD CONSTRAINT "MarketplaceMessage_toBusinessId_fkey" FOREIGN KEY ("toBusinessId") REFERENCES "Business"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
