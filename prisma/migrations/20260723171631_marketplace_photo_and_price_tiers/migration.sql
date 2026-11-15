-- Маркетплейс: замінюємо одну wholesalePrice на таблицю оптових цін по кількості
-- (MarketplacePriceTier) і додаємо фото товару.

ALTER TABLE "MarketplaceListing" ADD COLUMN "photoUrl" TEXT;

CREATE TABLE "MarketplacePriceTier" (
    "id" TEXT NOT NULL,
    "listingId" TEXT NOT NULL,
    "minQty" INTEGER NOT NULL,
    "price" INTEGER NOT NULL,
    CONSTRAINT "MarketplacePriceTier_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "MarketplacePriceTier_listingId_minQty_key" ON "MarketplacePriceTier"("listingId", "minQty");
ALTER TABLE "MarketplacePriceTier" ADD CONSTRAINT "MarketplacePriceTier_listingId_fkey" FOREIGN KEY ("listingId") REFERENCES "MarketplaceListing"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- Переносимо старі wholesalePrice існуючих лістингів у першу цінову сходинку (від 1 шт),
-- щоб не втратити дані, а тоді прибираємо стару колонку.
INSERT INTO "MarketplacePriceTier" ("id", "listingId", "minQty", "price")
SELECT substr(md5(random()::text || clock_timestamp()::text), 1, 25), "id", 1, "wholesalePrice" FROM "MarketplaceListing";

ALTER TABLE "MarketplaceListing" DROP COLUMN "wholesalePrice";
