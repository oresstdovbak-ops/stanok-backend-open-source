-- AlterTable
ALTER TABLE "Business" ADD COLUMN     "autoGreetEnabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "autoGreetPerPlatform" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN     "autoGreetTemplate" TEXT NOT NULL DEFAULT 'Вітаємо! Дякуємо за повідомлення — відповімо найближчим часом.',
ADD COLUMN     "autoGreetPlatforms" JSONB,
ADD COLUMN     "autoGreetTemplates" JSONB;
