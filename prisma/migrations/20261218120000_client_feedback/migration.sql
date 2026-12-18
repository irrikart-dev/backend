-- Terms acceptance
ALTER TABLE "User" ADD COLUMN "termsAcceptedAt" TIMESTAMP(3),
ADD COLUMN "termsVersion" TEXT;

-- Invoice series
ALTER TABLE "Order" ADD COLUMN "invoiceNumber" TEXT;
CREATE UNIQUE INDEX "Order_invoiceNumber_key" ON "Order"("invoiceNumber");

CREATE TABLE "InvoiceCounter" (
    "fy" TEXT NOT NULL,
    "last" INTEGER NOT NULL DEFAULT 0,
    CONSTRAINT "InvoiceCounter_pkey" PRIMARY KEY ("fy")
);

-- Smarter buy-X-get-Y coupons
ALTER TABLE "Coupon" ADD COLUMN "eligibleProductIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "eligibleCategoryIds" TEXT[] DEFAULT ARRAY[]::TEXT[],
ADD COLUMN "maxFreeUnits" INTEGER,
ADD COLUMN "autoApply" BOOLEAN NOT NULL DEFAULT false;
