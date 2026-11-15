-- Окрема базова "дроп-ціна" (за 1 шт) окремо від таблиці оптових знижок за обсяг,
-- і галерея фото (масив) замість одного photoUrl.

ALTER TABLE "MarketplaceListing" ADD COLUMN "photos" TEXT[] NOT NULL DEFAULT '{}';
UPDATE "MarketplaceListing" SET "photos" = ARRAY["photoUrl"]::text[] WHERE "photoUrl" IS NOT NULL AND "photoUrl" != '';
ALTER TABLE "MarketplaceListing" DROP COLUMN "photoUrl";

ALTER TABLE "MarketplaceListing" ADD COLUMN "dropPrice" INTEGER;
UPDATE "MarketplaceListing" ml
SET "dropPrice" = COALESCE(
  (SELECT price FROM "MarketplacePriceTier" WHERE "listingId" = ml.id ORDER BY "minQty" ASC LIMIT 1),
  0
);
-- Найдешевша сходинка (зазвичай від 1 шт) тепер представлена dropPrice — прибираємо дублікат,
-- лишаючи тільки сходинки для більших обсягів.
DELETE FROM "MarketplacePriceTier" t
WHERE t."minQty" = (
  SELECT MIN("minQty") FROM "MarketplacePriceTier" t2 WHERE t2."listingId" = t."listingId"
);

ALTER TABLE "MarketplaceListing" ALTER COLUMN "dropPrice" SET NOT NULL;
