-- Малий бізнес не повинен вручну розбиратись у Jarvis(Claude)/DUM-E(Groq) одразу
-- після реєстрації — дефолт для НОВИХ бізнесів тепер безкоштовний DUM-E. Існуючих
-- businesses цей ALTER не чіпає (SET DEFAULT впливає лише на майбутні INSERT без
-- явного значення aiProvider).
ALTER TABLE "Business" ALTER COLUMN "aiProvider" SET DEFAULT 'groq';
