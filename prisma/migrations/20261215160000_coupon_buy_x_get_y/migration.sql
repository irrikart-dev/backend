-- AlterEnum
ALTER TYPE "CouponType" ADD VALUE 'BUY_X_GET_Y';

-- AlterTable
ALTER TABLE "Coupon" ADD COLUMN     "buyQty" INTEGER,
ADD COLUMN     "getQty" INTEGER;
