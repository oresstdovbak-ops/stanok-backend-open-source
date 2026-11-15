-- Business.ownerGroupId - зв'язує кілька повністю автономних бізнесів одного власника для
-- перемикання без релогіну (routes/auth.js). Не unique - навмисно багато рядків ділять
-- одне значення. Суто адитивна міграція.
ALTER TABLE "Business" ADD COLUMN "ownerGroupId" TEXT;
CREATE INDEX "Business_ownerGroupId_idx" ON "Business"("ownerGroupId");
