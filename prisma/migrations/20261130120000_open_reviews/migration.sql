-- Anyone signed in can review; the order item is now only a purchase link.
ALTER TABLE "Review" ALTER COLUMN "orderItemId" DROP NOT NULL;
