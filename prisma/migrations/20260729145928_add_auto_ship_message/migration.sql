-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "autoShipMessageEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "autoShipMessageTemplate" TEXT NOT NULL DEFAULT 'Вітаю! Ваше замовлення відправлено, ось номер для відстеження: {{ttn}}. Гарного дня!';
