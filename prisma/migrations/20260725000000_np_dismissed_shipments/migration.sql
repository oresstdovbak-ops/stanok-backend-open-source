CREATE TABLE "NpDismissedShipment" (
    "id" TEXT NOT NULL,
    "businessId" TEXT NOT NULL,
    "ttn" TEXT NOT NULL,
    "dismissedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "NpDismissedShipment_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "NpDismissedShipment_businessId_ttn_key" ON "NpDismissedShipment"("businessId", "ttn");
