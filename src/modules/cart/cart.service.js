import repository from './cart.repository.js';
import { availableUnits as available, isProductSellable, unitLabel, variantLabel } from '../catalog/catalog.service.js';
import { AppError, NotFoundError, ConflictError, VendorConflictError } from '../../common/errors/AppError.js';

/** Most units of one product (all its variants together) a cart or order can hold. Bigger orders go through bulk enquiry. */
export const MAX_QTY_PER_PRODUCT = 5;

export const perProductLimitMessage = (title) =>
  `You can buy up to ${MAX_QTY_PER_PRODUCT} of ${title ?? 'a product'} per order. For more, send a bulk enquiry.`;

const purchasable = (variant) => isProductSellable(variant.product, variant.product.vendor);

// unpublished product or unpayable vendor — same 404 the catalogue gives a hidden product
function assertPurchasable(variant) {
  if (!purchasable(variant)) throw new NotFoundError('This product is no longer available');
}

function toCartItemDto(item) {
  const { variant } = item;
  const { product } = variant;
  const price = Number(item.priceSnapshot);

  return {
    id: item.id,
    variantId: variant.id,
    productId: product.id,
    name: product.title,
    slug: product.slug,
    image: product.images?.[0]?.url ?? null,
    sku: variant.sku,
    variantLabel: variantLabel(variant),
    unit: unitLabel(variant),
    quantity: item.quantity,
    price,
    lineTotal: price * item.quantity,
    // false once the product is hidden or its seller can't be paid — checkout will refuse
    // the cart until the line is removed
    purchasable: purchasable(variant),
    available: purchasable(variant) ? available(variant) : 0,
  };
}

function toCartDto(cart) {
  if (!cart) {
    return { id: null, status: 'ACTIVE', vendorId: null, items: [], itemCount: 0, subtotal: 0, total: 0 };
  }

  const items = cart.items.map(toCartItemDto);
  const subtotal = items.reduce((sum, i) => sum + i.lineTotal, 0);
  const itemCount = items.reduce((sum, i) => sum + i.quantity, 0);

  return { id: cart.id, status: cart.status, vendorId: cart.vendorId, items, itemCount, subtotal, total: subtotal };
}

// ponytail: no DB constraint stops two concurrent first-adds from racing to create two
// ACTIVE carts for the same user (schema only has an index, not a unique constraint on
// userId+ACTIVE). Add a partial unique index if that's ever observed in practice.
async function getOrCreateActiveCart(userId) {
  const existing = await repository.findActiveCartByUserId(userId);
  return existing ?? repository.createCart(userId);
}

export async function getCart(userId) {
  const cart = await repository.findActiveCartWithItems(userId);
  return toCartDto(cart);
}

export async function addItem(userId, item) {
  await addLine(userId, item);
  return getCart(userId);
}

/**
 * Adds one line without reading the cart back. `clamp` (used by merge/reorder) trims
 * the quantity to what the per-product limit still allows instead of refusing the line.
 */
async function addLine(userId, { variantId, quantity }, { clamp = false } = {}) {
  const variant = await repository.findVariantById(variantId);
  if (!variant) throw new NotFoundError('Product variant not found');
  assertPurchasable(variant);

  const cart = await getOrCreateActiveCart(userId);
  const newVendorId = variant.product.vendorId;

  // a cart only ever holds one vendor's products at a time — adding from a different
  // vendor is rejected so the client can prompt to clear the cart first, rather than
  // us silently splitting the order later
  if (cart.vendorId && cart.vendorId !== newVendorId) {
    const [currentVendor, newVendor] = await Promise.all([
      repository.findVendorById(cart.vendorId),
      repository.findVendorById(newVendorId),
    ]);
    throw new VendorConflictError(
      `Your cart has items from ${currentVendor?.storeName ?? 'another seller'} — clear it before adding items from ${newVendor?.storeName ?? 'this seller'}.`,
      {
        currentVendorId: cart.vendorId,
        currentVendorName: currentVendor?.storeName ?? null,
        newVendorId,
        newVendorName: newVendor?.storeName ?? null,
      }
    );
  }

  const existingItem = await repository.findCartItem(cart.id, variantId);
  const otherLines = await repository.sumProductQuantity(cart.id, variant.productId, existingItem?.id);
  const room = MAX_QTY_PER_PRODUCT - otherLines - (existingItem?.quantity ?? 0);
  if (clamp && room > 0) quantity = Math.min(quantity, room);
  if (quantity > room) throw new ConflictError(perProductLimitMessage(variant.product.title));
  const desiredQuantity = (existingItem?.quantity ?? 0) + quantity;

  if (desiredQuantity > available(variant)) {
    throw new ConflictError(`Only ${available(variant)} of this item available`);
  }

  const price = Number(variant.price);
  if (existingItem) {
    await repository.updateCartItemQuantity(existingItem.id, desiredQuantity, price);
  } else {
    await repository.createCartItem({ cartId: cart.id, variantId, quantity, priceSnapshot: price });
  }

  if (!cart.vendorId) await repository.setCartVendor(cart.id, newVendorId);
}

export async function updateItemQuantity(userId, itemId, quantity) {
  const cart = await repository.findActiveCartByUserId(userId);
  const item = cart && (await repository.findCartItemById(cart.id, itemId));
  if (!item) throw new NotFoundError('Cart item not found');

  const variant = await repository.findVariantById(item.variantId);
  if (!variant) throw new NotFoundError('Product variant not found');
  assertPurchasable(variant);
  if (quantity > available(variant)) {
    throw new ConflictError(`Only ${available(variant)} of this item available`);
  }
  const otherLines = await repository.sumProductQuantity(cart.id, variant.productId, item.id);
  if (otherLines + quantity > MAX_QTY_PER_PRODUCT) {
    throw new ConflictError(perProductLimitMessage(variant.product.title));
  }

  await repository.updateCartItemQuantity(itemId, quantity, Number(variant.price));
  return getCart(userId);
}

export async function removeItem(userId, itemId) {
  const cart = await repository.findActiveCartByUserId(userId);
  const item = cart && (await repository.findCartItemById(cart.id, itemId));
  if (!item) throw new NotFoundError('Cart item not found');

  await repository.deleteCartItem(itemId);
  if ((await repository.countCartItems(cart.id)) === 0) await repository.setCartVendor(cart.id, null);
  return getCart(userId);
}

export async function clearCart(userId) {
  const cart = await repository.findActiveCartByUserId(userId);
  if (cart) {
    await repository.deleteAllCartItems(cart.id);
    await repository.setCartVendor(cart.id, null);
  }
  return getCart(userId);
}

/**
 * Adds many lines at once — a guest cart the app kept locally until sign-in, or a past
 * order being re-ordered. Best-effort per line: anything that can't be added (gone, out
 * of stock, another vendor than what's already in the cart) is reported back in
 * `skipped` instead of failing the whole merge.
 */
export async function mergeItems(userId, items) {
  const skipped = [];
  for (const { variantId, quantity } of items) {
    try {
      await addLine(userId, { variantId, quantity }, { clamp: true });
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
      skipped.push({ variantId, quantity, reason: err.message });
    }
  }
  return { cart: await getCart(userId), skipped };
}
