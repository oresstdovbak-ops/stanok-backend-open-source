-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "autoShipDropMessageEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "autoShipDropMessageTemplate" TEXT NOT NULL DEFAULT 'Вітаю! ТТН по твоєму замовленню: {{ttn}}. Гарного дня!';
