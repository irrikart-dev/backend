import { Router } from 'express';
import * as controller from './reviews.controller.js';
import { authenticate, loadUser } from '../../common/middlewares/auth.js';
import { validate } from '../../common/middlewares/validate.js';
import { submitReviewSchema } from './reviews.validation.js';

const router = Router();

/**
 * @openapi
 * /reviews/product/{productId}:
 *   get:
 *     tags: [Reviews]
 *     summary: List a product's approved reviews
 *     description: Public. Newest first.
 *     responses:
 *       200: { description: Reviews }
 */
router.get('/product/:productId', controller.listForProduct);

/**
 * @openapi
 * /reviews:
 *   post:
 *     tags: [Reviews]
 *     summary: Review a product
 *     description: >
 *       Any signed-in user, one review per product. Body `{ productId, rating, comment? }`
 *       (`orderItemId` in place of `productId` is still accepted from older app builds).
 *       If the caller has a paid order for the product, the review shows a coarse
 *       "Bought 2 months ago" label (`purchaseLabel` on the list endpoint) — never the date.
 *       Live immediately — staff can reject it later from the admin panel — and
 *       recomputes the product's rating/reviewCount.
 *     security: [{ bearerAuth: [] }]
 *     responses:
 *       201: { description: Review created }
 *       401: { description: Missing, invalid, or revoked Firebase ID token }
 *       404: { description: Product (or order item) not found }
 *       409: { description: Already reviewed this product }
 */
router.post('/', authenticate, loadUser, validate(submitReviewSchema), controller.submitReview);

export default router;
