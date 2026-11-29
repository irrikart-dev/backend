-- One review per user per product (checked: no duplicates in production, 2026-11-30).
CREATE UNIQUE INDEX "Review_productId_userId_key" ON "Review"("productId", "userId");
