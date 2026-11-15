-- CreateTable
CREATE TABLE "UnmatchedWebhookAccount" (
    "id" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "recipientId" TEXT NOT NULL,
    "rawPayload" JSONB,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "UnmatchedWebhookAccount_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "UnmatchedWebhookAccount_source_createdAt_idx" ON "UnmatchedWebhookAccount"("source", "createdAt");
