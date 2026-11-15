-- CreateTable
CREATE TABLE "Member" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT,
    "passwordHash" TEXT,
    "inviteToken" TEXT,
    "status" TEXT NOT NULL DEFAULT 'pending',
    "canChats" BOOLEAN NOT NULL DEFAULT false,
    "canProducts" BOOLEAN NOT NULL DEFAULT false,
    "canNovaPoshta" BOOLEAN NOT NULL DEFAULT false,
    "canMarket" BOOLEAN NOT NULL DEFAULT false,
    "canFinance" BOOLEAN NOT NULL DEFAULT false,
    "canJarvis" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Member_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "Member_email_key" ON "Member"("email");

-- CreateIndex
CREATE UNIQUE INDEX "Member_inviteToken_key" ON "Member"("inviteToken");

-- AddForeignKey
ALTER TABLE "Member" ADD CONSTRAINT "Member_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
