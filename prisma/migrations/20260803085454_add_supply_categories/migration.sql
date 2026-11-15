-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "supplyCategories" TEXT[] DEFAULT ARRAY['Коробка', 'Чохол', 'Стікер зовні', 'Стікер всередині', 'Інше']::TEXT[];
