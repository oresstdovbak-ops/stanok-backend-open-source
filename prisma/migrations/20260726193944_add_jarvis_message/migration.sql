-- CreateTable
CREATE TABLE "JarvisMessage" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "role" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "toolName" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "JarvisMessage_pkey" PRIMARY KEY ("id")
);

-- AddForeignKey
ALTER TABLE "JarvisMessage" ADD CONSTRAINT "JarvisMessage_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE;
