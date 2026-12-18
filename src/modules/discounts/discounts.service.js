import repository from './discounts.repository.js';
import { NotFoundError, BadRequestError, ConflictError } from '../../common/errors/AppError.js';

export async function validateCoupon(code, { userId, cartSubtotal }) {
  const coupon = await repository.findByCode(code.trim());
  // someone else's personal coupon is "not found", not "not yours" — don't confirm it exists
  if (!coupon || !coupon.active || (coupon.customerId && coupon.customerId !== userId)) {
    throw new NotFoundError('Coupon not found');
  }

  if (coupon.expiresAt && coupon.expiresAt < new Date()) {
    throw new BadRequestError('Coupon has expired');
  }
  if (coupon.minCartValue && cartSubtotal < Number(coupon.minCartValue)) {
    throw new BadRequestError(`Minimum cart value of ${coupon.minCartValue} required`);
  }
  if (coupon.usageLimit != null) {
    const uses = await repository.countUsages(coupon.id);
    if (uses >= coupon.usageLimit) throw new ConflictError('Coupon usage limit reached');
  }
  if (coupon.perUserLimit != null) {
    // ponytail: count-then-record race if the same user fires two concurrent checkouts with
    // this code — add a unique constraint if that's ever observed in practice
    const uses = await repository.countUsagesForUser(coupon.id, userId);
    if (uses >= coupon.perUserLimit) throw new ConflictError('You have already used this coupon');
  }

  if (coupon.firstOrderOnly && (await repository.countRealOrders(userId)) > 0) {
    throw new BadRequestError('This coupon is only for your first order');
  }

  return coupon;
}

/** Coupons the app can show this customer right now — listed ones plus their personal ones, minus any they can't use. */
export async function listOffers(userId) {
  const now = new Date();
  const [coupons, realOrders] = await Promise.all([repository.listOffersFor(userId, now), repository.countRealOrders(userId)]);
  const { all, mine } = await repository.usageCounts(coupons.map((c) => c.id), userId);
  return coupons
    .filter(
      (c) =>
        !(c.firstOrderOnly && realOrders > 0) &&
        !(c.usageLimit != null && (all.get(c.id) ?? 0) >= c.usageLimit) &&
        !(c.perUserLimit != null && (mine.get(c.id) ?? 0) >= c.perUserLimit)
    )
    .map((c) => ({
      code: c.code,
      description: c.description,
      type: c.type,
      value: Number(c.value),
      buyQty: c.buyQty,
      getQty: c.getQty,
      maxFreeUnits: c.maxFreeUnits,
      eligibleProductIds: c.eligibleProductIds,
      eligibleCategoryIds: c.eligibleCategoryIds,
      autoApply: c.autoApply,
      minCartValue: c.minCartValue == null ? null : Number(c.minCartValue),
      expiresAt: c.expiresAt,
      firstOrderOnly: c.firstOrderOnly,
      personal: Boolean(c.customerId),
    }));
}

/** Whether a cart line counts towards a BUY_X_GET_Y coupon. Lines without product info (old callers) always count. */
export function isEligible(coupon, line) {
  const products = coupon.eligibleProductIds ?? [];
  const categories = coupon.eligibleCategoryIds ?? [];
  if (!products.length && !categories.length) return true;
  if (line.productId && products.includes(line.productId)) return true;
  return (line.categoryIds ?? []).some((id) => categories.includes(id));
}

/**
 * Prices a coupon against the cart. lineItems: [{ variantId?, productId?, categoryIds?, quantity, unitPrice }].
 *
 * BUY_X_GET_Y pools every eligible unit in the cart — so buying one eligible product and
 * adding a second eligible one clubs them into the offer — then, for each full set of
 * (buy + get) units, the `get` cheapest units go free, up to maxFreeUnits.
 *
 * Returns { discount, freeItems: [{ variantId, quantity }], nudge } where nudge is the
 * "add N more" hint when the cart is short of the next free unit.
 */
export function evaluateCoupon(coupon, lineItems) {
  const cartSubtotal = lineItems.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0);
  if (coupon.type !== 'BUY_X_GET_Y') {
    const value = Number(coupon.value);
    const raw = coupon.type === 'PERCENT' ? (cartSubtotal * value) / 100 : value;
    return { discount: Math.min(Math.round(raw), cartSubtotal), freeItems: [], nudge: null };
  }

  const set = coupon.buyQty + coupon.getQty;
  // one entry per unit, dearest first, so the cheapest units are the ones given free
  const units = lineItems
    .filter((l) => isEligible(coupon, l))
    .flatMap((l) => Array.from({ length: l.quantity }, () => ({ variantId: l.variantId, price: l.unitPrice })))
    .sort((a, b) => b.price - a.price);
  const cap = coupon.maxFreeUnits ?? Infinity;
  const freeCount = Math.min(Math.floor(units.length / set) * coupon.getQty, cap);
  const free = freeCount > 0 ? units.slice(-freeCount) : [];

  const byVariant = new Map();
  for (const u of free) byVariant.set(u.variantId, (byVariant.get(u.variantId) ?? 0) + 1);
  const discount = Math.min(Math.round(free.reduce((sum, u) => sum + u.price, 0)), cartSubtotal);

  let nudge = null;
  if (freeCount < cap) {
    const need = set - (units.length % set);
    const items = (n) => `${n} more eligible item${n === 1 ? '' : 's'}`;
    nudge = `Add ${items(need)} to get ${coupon.getQty} free`;
  }
  return {
    discount,
    freeItems: [...byVariant].filter(([id]) => id).map(([variantId, quantity]) => ({ variantId, quantity })),
    nudge,
  };
}

/** The discount alone. Throws for a buy-x-get-y coupon the cart doesn't qualify for yet. */
export function calculateDiscount(coupon, lineItems) {
  const { discount, nudge } = evaluateCoupon(coupon, lineItems);
  // a ₹0 apply would still burn a per-customer use at checkout
  if (coupon.type === 'BUY_X_GET_Y' && discount === 0) {
    throw new BadRequestError(nudge ? `${nudge} with this coupon` : 'Your cart does not qualify for this coupon');
  }
  return discount;
}

/**
 * The best auto-apply coupon for this cart, or null. Each candidate goes through the
 * same checks as a typed code; ones the cart or customer don't qualify for are skipped.
 */
export async function bestAutoCoupon(userId, lineItems) {
  const cartSubtotal = lineItems.reduce((sum, i) => sum + i.quantity * i.unitPrice, 0);
  const candidates = await repository.listAutoApply(userId, new Date());
  let best = null;
  for (const c of candidates) {
    try {
      const coupon = await validateCoupon(c.code, { userId, cartSubtotal });
      const result = evaluateCoupon(coupon, lineItems);
      if (result.discount > 0 && (!best || result.discount > best.result.discount)) best = { coupon, result };
    } catch {
      // not usable by this customer right now — try the next one
    }
  }
  return best;
}

/** Offers the cart could still unlock: the nudge for each auto-apply buy-x-get-y offer it doesn't fully use. */
export async function offerHints(userId, lineItems, appliedCouponId) {
  const candidates = await repository.listAutoApply(userId, new Date());
  const hints = [];
  for (const c of candidates) {
    if (c.type !== 'BUY_X_GET_Y' || c.id === appliedCouponId) continue;
    const { nudge } = evaluateCoupon(c, lineItems);
    if (nudge && lineItems.some((l) => isEligible(c, l))) hints.push({ code: c.code, description: c.description, message: nudge });
  }
  return hints;
}

export function recordUsage(tx, { couponId, userId, orderId }) {
  return repository.createUsage({ couponId, userId, orderId }, tx);
}

export function releaseUsage(tx, orderId) {
  return repository.deleteUsageByOrderId(orderId, tx);
}

// ---- admin: coupon management + usage analytics ----

function toCouponDto(c, stats) {
  return {
    id: c.id,
    code: c.code,
    type: c.type,
    value: Number(c.value),
    buyQty: c.buyQty,
    getQty: c.getQty,
    eligibleProductIds: c.eligibleProductIds,
    eligibleCategoryIds: c.eligibleCategoryIds,
    maxFreeUnits: c.maxFreeUnits,
    autoApply: c.autoApply,
    minCartValue: c.minCartValue == null ? null : Number(c.minCartValue),
    usageLimit: c.usageLimit,
    perUserLimit: c.perUserLimit,
    expiresAt: c.expiresAt,
    active: c.active,
    description: c.description,
    listed: c.listed,
    firstOrderOnly: c.firstOrderOnly,
    customer: c.customer ?? null,
    createdAt: c.createdAt,
    uses: stats?.uses ?? 0,
    uniqueCustomers: stats?.users.size ?? 0,
    // discount isn't stored on the order — it's whatever the coupon took off the line
    // totals, same derivation as orders.service.js's order DTO
    discountGiven: stats?.discountGiven ?? 0,
    revenue: stats?.revenue ?? 0,
  };
}

export async function listCoupons() {
  const [coupons, usages] = await Promise.all([repository.list(), repository.listUsagesWithOrders()]);

  const stats = new Map();
  for (const u of usages) {
    const s = stats.get(u.couponId) ?? { uses: 0, users: new Set(), discountGiven: 0, revenue: 0 };
    const subtotal = u.order.items.reduce((sum, i) => sum + i.quantity * Number(i.unitPrice), 0);
    const total = Number(u.order.totalAmount);
    s.uses += 1;
    s.users.add(u.userId);
    s.discountGiven += Math.max(subtotal - total, 0);
    s.revenue += total;
    stats.set(u.couponId, s);
  }

  return coupons.map((c) => toCouponDto(c, stats.get(c.id)));
}

// the admin form takes the customer's email or phone; stored as their user id
async function withCustomer({ customerContact, ...input }) {
  if (customerContact === undefined) return input;
  if (!customerContact) return { ...input, customerId: null };
  const user = await repository.findCustomerByContact(customerContact);
  if (!user) throw new BadRequestError(`No customer account with email or phone ${customerContact}`);
  return { ...input, customerId: user.id };
}

export async function createCoupon(raw) {
  const input = await withCustomer(raw);
  const code = input.code.trim().toUpperCase();
  if (await repository.findByCode(code)) throw new ConflictError(`Coupon ${code} already exists`);
  const row = await repository.create({ ...input, code });
  return toCouponDto(row);
}

export async function updateCoupon(id, raw) {
  let input = await withCustomer(raw);
  const existing = await repository.findById(id);
  if (!existing) throw new NotFoundError('Coupon not found');
  // a partial patch can flip FLAT→PERCENT without resending value, so check the merged result
  if ((input.type ?? existing.type) === 'PERCENT' && (input.value ?? Number(existing.value)) > 100) {
    throw new BadRequestError('A percentage discount can be at most 100');
  }
  const type = input.type ?? existing.type;
  const merged = (k) => (input[k] !== undefined ? input[k] : existing[k]); // null clears, undefined keeps
  if (type === 'BUY_X_GET_Y' && !(merged('buyQty') && merged('getQty'))) {
    throw new BadRequestError('Buy and get quantities are required');
  }
  if (type !== 'BUY_X_GET_Y' && !((input.value ?? Number(existing.value)) > 0)) {
    throw new BadRequestError('Value must be more than 0');
  }
  if (input.code !== undefined) {
    input = { ...input, code: input.code.trim().toUpperCase() };
    const clash = await repository.findByCode(input.code);
    if (clash && clash.id !== id) throw new ConflictError(`Coupon ${input.code} already exists`);
  }
  await repository.update(id, input);
  return (await listCoupons()).find((c) => c.id === id);
}

// a redeemed coupon is referenced by its usages (and the orders behind them), so it
// can only be switched off, not deleted
export async function deleteCoupon(id) {
  if (!(await repository.findById(id))) throw new NotFoundError('Coupon not found');
  if (await repository.countUsages(id)) {
    throw new ConflictError('This coupon has been used — deactivate it instead');
  }
  await repository.delete(id);
}
