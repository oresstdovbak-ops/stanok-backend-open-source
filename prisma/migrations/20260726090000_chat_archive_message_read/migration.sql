ALTER TABLE "Chat" ADD COLUMN "archived" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "Message" ADD COLUMN "read" BOOLEAN NOT NULL DEFAULT false;

-- Уся наявна історія на момент міграції вважається прочитаною: інакше після імпорту
-- всі 700+ старих повідомлень зненацька підсвітяться як нові.
UPDATE "Message" SET "read" = true;
