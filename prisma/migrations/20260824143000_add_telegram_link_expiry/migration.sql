-- Business.telegramLinkCode раніше не мав терміну дії - без нього код, якщо колись
-- просочився б, лишався б робочим назавжди. Суто адитивна міграція.
ALTER TABLE "Business" ADD COLUMN "telegramLinkCodeExpiresAt" TIMESTAMP(3);
