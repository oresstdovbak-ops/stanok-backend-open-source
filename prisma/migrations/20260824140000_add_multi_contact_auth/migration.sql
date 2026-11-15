-- Business: email стає необов'язковим (реєстрація тепер приймає email АБО телефон АБО
-- Telegram-юзернейм, лишається рівно одне з трьох заповненим) + чотири нові nullable-unique
-- поля. Суто адитивна міграція - нічого не видаляється, існуючі рядки (усі мають email)
-- лишаються повністю робочими без жодних змін.
ALTER TABLE "Business" ALTER COLUMN "email" DROP NOT NULL;
ALTER TABLE "Business" ADD COLUMN "phone" TEXT;
ALTER TABLE "Business" ADD COLUMN "telegramUsername" TEXT;
ALTER TABLE "Business" ADD COLUMN "telegramChatId" TEXT;
ALTER TABLE "Business" ADD COLUMN "telegramLinkCode" TEXT;

CREATE UNIQUE INDEX "Business_phone_key" ON "Business"("phone");
CREATE UNIQUE INDEX "Business_telegramUsername_key" ON "Business"("telegramUsername");
CREATE UNIQUE INDEX "Business_telegramChatId_key" ON "Business"("telegramChatId");
CREATE UNIQUE INDEX "Business_telegramLinkCode_key" ON "Business"("telegramLinkCode");
