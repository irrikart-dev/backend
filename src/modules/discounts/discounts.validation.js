import { z } from 'zod';

const couponFields = {
  code: z.string().trim().min(3).max(32).regex(/^[A-Za-z0-9_-]+$/, 'Letters, numbers, - and _ only'),
  type: z.enum(['FLAT', 'PERCENT', 'BUY_X_GET_Y']),
  // unused (0) for BUY_X_GET_Y
  value: z.number().nonnegative(),
  buyQty: z.number().int().positive().nullable().optional(),
  getQty: z.number().int().positive().nullable().optional(),
  // BUY_X_GET_Y only — empty lists = every product
  eligibleProductIds: z.array(z.string().min(1)).max(500).optional(),
  eligibleCategoryIds: z.array(z.string().min(1)).max(200).optional(),
  maxFreeUnits: z.number().int().positive().nullable().optional(),
  autoApply: z.boolean().optional(),
  minCartValue: z.number().nonnegative().nullable().optional(),
  usageLimit: z.number().int().positive().nullable().optional(),
  perUserLimit: z.number().int().positive().nullable().optional(),
  expiresAt: z.coerce.date().nullable().optional(),
  active: z.boolean().optional(),
  description: z.string().trim().max(120).nullable().optional(),
  listed: z.boolean().optional(),
  firstOrderOnly: z.boolean().optional(),
  // email or phone of the one customer who may use it; null clears it
  customerContact: z.string().trim().max(120).nullable().optional(),
};

const percentCap = (c) => c.type !== 'PERCENT' || c.value === undefined || c.value <= 100;
const percentCapError = { message: 'A percentage discount can be at most 100', path: ['value'] };

export const createCouponSchema = z.object({
  body: z
    .object(couponFields)
    .refine(percentCap, percentCapError)
    .refine((c) => c.type === 'BUY_X_GET_Y' || c.value > 0, { message: 'Value must be more than 0', path: ['value'] })
    .refine((c) => c.type !== 'BUY_X_GET_Y' || (c.buyQty && c.getQty), {
      message: 'Buy and get quantities are required',
      path: ['buyQty'],
    }),
});

// percent cap and buy/get quantities are checked against the stored coupon in discounts.service.js
export const updateCouponSchema = z.object({
  body: z.object(couponFields).partial(),
});
