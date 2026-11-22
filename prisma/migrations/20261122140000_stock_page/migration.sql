CREATE TABLE "StockPage" (
    "businessId" TEXT NOT NULL,
    "token" TEXT NOT NULL,
    CONSTRAINT "StockPage_pkey" PRIMARY KEY ("businessId"),
    CONSTRAINT "StockPage_businessId_fkey" FOREIGN KEY ("businessId") REFERENCES "Business"("id") ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "StockPage_token_key" ON "StockPage"("token");
