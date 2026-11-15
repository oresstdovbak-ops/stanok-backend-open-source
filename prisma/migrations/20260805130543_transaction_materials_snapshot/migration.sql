-- Структурований знімок розхідників ручного продажу — щоб DELETE міг точно повернути їх на
-- склад, а не парсити людський текст notes.
ALTER TABLE "Transaction" ADD COLUMN "materialsSnapshot" JSONB;
