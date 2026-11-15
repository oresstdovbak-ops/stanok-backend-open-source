-- Замінює один загальний перемикач Business.supplyItemsAutoLink на список категорій, для
-- яких дозволена прив'язка матеріалу до товару. Businesses, у яких перемикач був увімкнено,
-- отримують усі свої поточні supplyCategories як bindable — щоб поведінка не змінилась
-- непомітно для тих, хто вже цим користувався.

-- AlterTable: додаємо нову колонку
ALTER TABLE "Business" ADD COLUMN "supplyBindableCategories" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[];

-- Перенести стан: якщо було увімкнено глобально — увімкнути для всіх наявних категорій
UPDATE "Business" SET "supplyBindableCategories" = "supplyCategories" WHERE "supplyItemsAutoLink" = true;

-- AlterTable: прибираємо стару колонку
ALTER TABLE "Business" DROP COLUMN "supplyItemsAutoLink";
