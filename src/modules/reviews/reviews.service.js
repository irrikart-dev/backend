import repository from './reviews.repository.js';
import { ConflictError, NotFoundError } from '../../common/errors/AppError.js';

// Orders that count as a purchase for the "Bought …" label: paid, not
// necessarily delivered — there's no shipment-status pipeline driving orders
// past CONFIRMED yet (Shiprocket, not built).
const REVIEWABLE_ORDER_STATUSES = ['CONFIRMED', 'PACKED', 'SHIPPED', 'DELIVERED'];

// Coarse on purpose: other shoppers see roughly how long the reviewer has had
// it, never the order date.
export function boughtAgo(purchasedAt, now = new Date()) {
  const days = Math.floor((now - purchasedAt) / 86_400_000);
  if (days < 1) return 'Bought today';
  if (days < 30) return days === 1 ? 'Bought a day ago' : `Bought ${days} days ago`;
  if (days < 365) {
    const months = Math.min(11, Math.floor(days / 30));
    return months === 1 ? 'Bought a month ago' : `Bought ${months} months ago`;
  }
  const years = Math.floor(days / 365);
  return years === 1 ? 'Bought a year ago' : `Bought ${years} years ago`;
}

function toReviewDto(review) {
  const purchasedAt = review.orderItem?.order.createdAt;
  return {
    id: review.id,
    rating: review.rating,
    comment: review.comment,
    createdAt: review.createdAt,
    userName: review.user?.name ?? 'IrriKart customer',
    // null → the reviewer hasn't bought it
    purchaseLabel: purchasedAt ? boughtAgo(purchasedAt) : null,
  };
}

// Anyone signed in can review a product, once. A paid purchase isn't required;
// when there is one, the review links to it for the "Bought …" label.
export async function submitReview(userId, { productId, orderItemId, rating, comment }) {
  if (orderItemId) {
    // older app builds review from an order item
    const item = await repository.findOrderItemForUser(orderItemId, userId);
    if (!item) throw new NotFoundError('Order item not found');
    productId = item.variant.productId;
  } else if (!(await repository.productExists(productId))) {
    throw new NotFoundError('Product not found');
  }

  // friendly 409; a double-tap race is caught by @@unique([productId, userId]) (P2002 → 409)
  if (await repository.findForUserAndProduct(userId, productId)) {
    throw new ConflictError('You already reviewed this product');
  }

  const purchase = await repository.findFirstPaidOrderItem(userId, productId, REVIEWABLE_ORDER_STATUSES);

  // live on submit — staff moderate after the fact (setStatusForAdmin)
  await repository.create({
    productId,
    userId,
    orderItemId: purchase?.id ?? null,
    rating,
    comment: comment ?? null,
    status: 'APPROVED',
  });

  await repository.recomputeProductRating(productId);
}

export async function listForProduct(productId) {
  const reviews = await repository.listForProduct(productId);
  return reviews.map(toReviewDto);
}

// ---- admin moderation ----
// Reviews still go live on submit; moderation is after the fact — staff hide a
// review by rejecting it (or restore it), and the product/vendor rating follows.

function toAdminDto(r) {
  return {
    id: r.id,
    rating: r.rating,
    comment: r.comment,
    status: r.status,
    createdAt: r.createdAt,
    product: r.product,
    customer: r.user,
  };
}

export async function listForAdmin({ status, rating, search, page, limit }) {
  const contains = (field) => ({ [field]: { contains: search, mode: 'insensitive' } });
  const where = {
    ...(status ? { status } : {}),
    ...(rating ? { rating } : {}),
    ...(search
      ? { OR: [contains('comment'), { product: contains('title') }, { user: { OR: ['name', 'phone', 'email'].map(contains) } }] }
      : {}),
  };
  const [rows, total] = await Promise.all([
    repository.listForAdmin(where, { skip: (page - 1) * limit, take: limit }),
    repository.countForAdmin(where),
  ]);
  return { items: rows.map(toAdminDto), page, limit, total };
}

export async function setStatusForAdmin(id, status) {
  const existing = await repository.findById(id);
  if (!existing) throw new NotFoundError('Review not found');
  const row = await repository.updateStatus(id, status);
  if (existing.status !== status) await repository.recomputeProductRating(row.productId);
  return toAdminDto(row);
}
