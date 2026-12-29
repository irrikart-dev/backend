// End-to-end check of checkout → payment → fulfilment → cancellation/refund, plus the
// catalog/cart/inventory/staff pieces they lean on. Talks to the DB directly through the
// services, with the payment gateway stubbed and all outbound HTTP (Shiprocket) blocked.
//
// Writes rows, so it refuses to run against anything but a local database:
//   DATABASE_URL=postgresql://postgres@localhost:5432/irrikart_test \
//   DIRECT_URL=$DATABASE_URL RAZORPAY_KEY_ID=x RAZORPAY_KEY_SECRET=x COD_ENABLED=true COD_MAX_ORDER_AMOUNT=1000 \
//   node scripts/check-order-flows.js
import assert from 'node:assert/strict';
import axios from 'axios';

if (!/localhost|127\.0\.0\.1/.test(process.env.DATABASE_URL ?? '')) {
  console.error('Refusing to run: DATABASE_URL must point at a local database.');
  process.exit(1);
}

// before any module creates its axios instance — instances copy the default adapter
axios.defaults.adapter = async () => {
  throw new Error('outbound HTTP disabled in check-order-flows');
};

const { prisma } = await import('../src/config/db.js');
const { settleBackground } = await import('../src/common/utils/background.js');
const { paymentProvider } = await import('../src/modules/payments/providers/index.js');
const orders = await import('../src/modules/orders/orders.service.js');
const payments = await import('../src/modules/payments/payments.service.js');
const cart = await import('../src/modules/cart/cart.service.js');
const catalog = await import('../src/modules/catalog/catalog.service.js');
const inventory = await import('../src/modules/inventory/inventory.service.js');
const admin = await import('../src/modules/admin/admin.service.js');
const reviews = await import('../src/modules/reviews/reviews.service.js');
const returns = await import('../src/modules/returns/returns.service.js');
const notifications = await import('../src/modules/notifications/notifications.service.js');
const { push } = await import('../src/modules/notifications/channels/push.channel.js');
const { renderInvoice } = await import('../src/modules/orders/orders.invoice.js');
const { requirePermission } = await import('../src/common/middlewares/auth.js');

// ---- gateway stub (ids carry the run's tag so reruns on the same DB don't collide) ----
const tag = Date.now().toString(36);
const refunds = [];
let seq = 0;
Object.assign(paymentProvider, {
  createOrder: async ({ amount }) => ({ id: `order_${tag}_${++seq}`, amount }),
  createCustomer: async () => `cust_${tag}_${++seq}`,
  refund: async (paymentId, opts) => {
    refunds.push({ paymentId, ...opts });
    return { id: `rfnd_${tag}_${++seq}`, status: 'processed' };
  },
  verifyWebhookSignature: () => true,
});
// ---- push stub: tokens starting "dead" come back as uninstalled ----
const pushes = [];
push.sendToTokens = async (tokens, message) => {
  pushes.push({ tokens, message });
  const deadTokens = tokens.filter((t) => t.startsWith('dead'));
  return { sent: tokens.length - deadTokens.length, failed: deadTokens.length, deadTokens };
};
const webhook = (event, providerOrderId, paymentId) =>
  payments.handleWebhookEvent(Buffer.from('{}'), 'sig', {
    event,
    payload: { payment: { entity: { id: paymentId, order_id: providerOrderId, method: 'upi' } } },
  });

const variantRow = (id) => prisma.productVariant.findUnique({ where: { id } });

// ---- fixtures ----
const user = await prisma.user.create({ data: { firebaseUid: `fb-${tag}`, email: `c-${tag}@x.in`, name: 'Cust' } });
const ownerUser = await prisma.user.create({ data: { firebaseUid: `fbv-${tag}`, email: `v-${tag}@x.in`, role: 'VENDOR' } });
const vendor = await prisma.vendor.create({ data: { storeName: 'Store', slug: `store-${tag}`, ownerUserId: ownerUser.id } });
const otherVendor = await prisma.vendor.create({ data: { storeName: 'Other', slug: `other-${tag}` } });
const category = await prisma.category.create({ data: { name: 'Cat', slug: `cat-${tag}` } });
const address = await prisma.address.create({
  data: { userId: user.id, name: 'Cust', phone: '9999999999', line1: 'L1', city: 'Pune', state: 'MH', pincode: '411001' },
});

const brand = await catalog.createBrand({ name: `Brand ${tag}` });
const cheap = await catalog.createProduct({ vendorId: vendor.id, category: category.id, name: `Cheap ${tag}`, price: 100, stockQty: 50, brandId: brand.id });
const pricey = await catalog.createProduct({ vendorId: vendor.id, category: category.id, name: `Pricey ${tag}`, price: 900, stockQty: 5 });
await catalog.updateProductVariant(pricey.id, pricey.variantId, { size: '2" – Solvent', color: 'Red' });
const draft = await catalog.createProduct({ vendorId: vendor.id, category: category.id, name: `Draft ${tag}`, price: 50, status: 'DRAFT' });
const foreign = await catalog.createProduct({ vendorId: otherVendor.id, category: category.id, name: `Foreign ${tag}`, price: 10, stockQty: 5 });

// ---- catalog: filters, sort, status, brands ----
const list = (q) => catalog.listPublicProducts({ page: 1, limit: 50, categoryId: category.id, ...q });
assert.deepEqual((await list({ sort: 'price_asc' })).items.map((p) => p.name), [`Foreign ${tag}`, `Cheap ${tag}`, `Pricey ${tag}`]);
assert.deepEqual((await list({ sort: 'price_desc' })).items.map((p) => p.price), [900, 100, 10]);
assert.equal((await list({ minPrice: 50, maxPrice: 500 })).total, 1);
assert.equal((await list({ brandId: brand.id })).items[0].brandName, brand.name);
assert.equal((await list({ vendorId: otherVendor.id })).total, 1);
assert.ok(!(await list({})).items.some((p) => p.id === draft.id), 'draft product listed');
await assert.rejects(catalog.getPublicProduct(draft.id), /not found/i);
await assert.rejects(catalog.deleteBrand(brand.id), /1 product/);
assert.equal((await catalog.bulkUpdateProducts({ ids: [draft.id], status: 'ARCHIVED' })).updated, 1);

// ---- sub-categories: one level deep; a parent lists and counts its children's products ----
const parentCat = await catalog.createCategory({ name: `Parent ${tag}` });
const childCat = await catalog.createCategory({ name: `Child ${tag}`, parentId: parentCat.id });
assert.equal(childCat.parentId, parentCat.id);
await assert.rejects(catalog.createCategory({ name: `Grandchild ${tag}`, parentId: childCat.id }), /one level deep/);
await assert.rejects(catalog.updateCategory(parentCat.id, { parentId: category.id }), /has sub-categories/);
await assert.rejects(catalog.updateCategory(parentCat.id, { parentId: parentCat.id }), /own parent/);
const nested = await catalog.createProduct({ vendorId: vendor.id, category: childCat.id, name: `Nested ${tag}`, price: 70, stockQty: 3 });
const parentList = await catalog.listPublicProducts({ page: 1, limit: 50, categoryId: parentCat.id });
assert.deepEqual(parentList.items.map((p) => p.id), [nested.id]);
assert.equal((await catalog.listPublicProducts({ page: 1, limit: 50, categoryId: childCat.id })).total, 1);
const cats = await catalog.listCategories();
assert.equal(cats.find((c) => c.id === parentCat.id).productCount, 1);
assert.equal(cats.find((c) => c.id === parentCat.id).parentId, null);
await assert.rejects(catalog.deleteCategory(parentCat.id), /1 sub-category/);
await catalog.deleteProduct(nested.id);

// ---- wishlist / recently viewed ----
await catalog.addToWishlist(user.id, cheap.id);
await catalog.addToWishlist(user.id, cheap.id);
assert.equal((await catalog.listWishlist(user.id)).length, 1);
await assert.rejects(catalog.addToWishlist(user.id, draft.id), /not found/i);
await catalog.recordView(user.id, cheap.id);
await catalog.recordView(user.id, pricey.id);
await catalog.recordView(user.id, cheap.id);
assert.deepEqual((await catalog.listRecentlyViewed(user.id)).map((p) => p.id), [cheap.id, pricey.id]);

// ---- guest cart merge ----
const merged = await cart.mergeItems(user.id, [
  { variantId: cheap.variantId, quantity: 2 },
  { variantId: foreign.variantId, quantity: 1 },
  { variantId: pricey.variantId, quantity: 99 },
]);
// pricey's 99 is clamped to the 5-per-product cap instead of being skipped; foreign is still skipped
assert.equal(merged.cart.itemCount, 2 + 5);
assert.equal(merged.skipped.length, 1);
// drop the clamped line so the COD checkout below stays under its limit
await cart.removeItem(user.id, merged.cart.items.find((i) => i.variantId === pricey.variantId).id);

// ---- COD: confirmed at once, stock taken, cart converted; limit enforced ----
const cod = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' });
assert.equal(cod.status, 'CONFIRMED');
assert.equal((await variantRow(cheap.variantId)).stock, 48);
assert.equal((await cart.getCart(user.id)).itemCount, 0);
// a hidden product can't be carted
await assert.rejects(cart.addItem(user.id, { variantId: draft.variantId, quantity: 1 }), /no longer available/i);
await cart.addItem(user.id, { variantId: pricey.variantId, quantity: 5 });
assert.equal((await cart.getCart(user.id)).items[0].variantLabel, '2" – Solvent · Red');
await assert.rejects(orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' }), /Cash on delivery is available on orders up to/);

// ---- online: failed attempt keeps the order payable, retry captures it ----
const online = await orders.checkout(user, { addressId: address.id });
assert.ok(online.customerId?.startsWith('cust_'));
assert.equal((await variantRow(pricey.variantId)).reserved, 5);
await webhook('payment.failed', online.providerOrderId, `pay_fail_${tag}`);
let o = await orders.getOrder(user.id, online.orderId);
assert.equal(o.items[0].variantId, pricey.variantId);
assert.equal(o.items[0].variantLabel, '2" – Solvent · Red', 'order line lost the variant');
assert.equal(o.status, 'PAYMENT_FAILED');
assert.equal(o.paymentStatus, 'FAILED');
assert.equal((await variantRow(pricey.variantId)).reserved, 5, 'failed payment released the stock hold');
assert.equal((await orders.payOrder(user, online.orderId)).providerOrderId, online.providerOrderId);
await webhook('payment.captured', online.providerOrderId, `pay_ok_${tag}`);
o = await orders.getOrder(user.id, online.orderId);
assert.equal(o.status, 'CONFIRMED');
assert.equal(o.paymentStatus, 'CAPTURED');
assert.ok(!('vendorAmount' in o) && !('platformAmount' in o), 'commission split leaked to customer');
assert.equal(typeof (await orders.getOrderForAdmin(online.orderId)).vendorAmount, 'number');
assert.deepEqual(await variantRow(pricey.variantId).then((v) => [v.stock, v.reserved]), [0, 0]);

// ---- invoice ----
const pdf = await renderInvoice(await orders.getOrderForInvoice(online.orderId, { userId: user.id }));
assert.equal(pdf.subarray(0, 4).toString(), '%PDF');

// ---- customer cancels a paid order: restock + full refund ----
const cancelled = await orders.cancelOrderByCustomer(user.id, online.orderId, { reason: 'changed my mind' });
assert.equal(cancelled.status, 'CANCELLED');
assert.equal(cancelled.refundStatus, 'processed');
assert.equal(refunds.at(-1).amount, 4500 * 100);
assert.equal((await variantRow(pricey.variantId)).stock, 5);
// the customer's order detail shows the refund and why it happened
const [cancelRefund] = (await orders.getOrder(user.id, online.orderId)).refunds;
assert.deepEqual([cancelRefund.amount, cancelRefund.status], [4500, 'processed']);
assert.match(cancelRefund.reason, /changed my mind/);
// Razorpay's refund.processed webhook for a refund we already recorded only updates it — no duplicate
await payments.handleWebhookEvent('{}', 'sig', {
  event: 'refund.processed',
  payload: { refund: { entity: { id: (await prisma.refund.findFirst({ where: { orderId: online.orderId } })).razorpayRefundId, status: 'processed', amount: 450000 } } },
});
assert.equal((await orders.getOrder(user.id, online.orderId)).refunds.length, 1);
await assert.rejects(orders.getOrderForInvoice(online.orderId, { userId: user.id }), /No invoice/);

// ---- a failed-payment order can be cancelled; its hold is released, nothing refunded ----
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 4 });
const failedThenCancelled = await orders.checkout(user, { addressId: address.id });
await webhook('payment.failed', failedThenCancelled.providerOrderId, `pay_f2_${tag}`);
const refundsBefore = refunds.length;
assert.equal((await orders.cancelOrderByCustomer(user.id, failedThenCancelled.orderId, { reason: 'gave up' })).refundStatus, null);
assert.equal(refunds.length, refundsBefore);
assert.equal((await variantRow(cheap.variantId)).reserved, 0);
await assert.rejects(orders.payOrder(user, failedThenCancelled.orderId), /cancelled/);

// ---- unpaid order expires, a late payment is refunded ----
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 1 });
const stale = await orders.checkout(user, { addressId: address.id });
await prisma.order.update({ where: { id: stale.orderId }, data: { createdAt: new Date(Date.now() - 3600_000) } });
await orders.expireStaleOrders();
assert.equal((await orders.getOrder(user.id, stale.orderId)).status, 'CANCELLED');
assert.equal((await variantRow(cheap.variantId)).reserved, 0);
const refundCount = refunds.length;
await webhook('payment.captured', stale.providerOrderId, `pay_late_${tag}`);
assert.equal(refunds.length, refundCount + 1, 'late capture not refunded');

// ---- vendor flow: accept → pack → ship, admin delivers; reject refunds ----
// unpaid checkouts above leave their lines in the cart; start clean so the 5-per-product cap isn't hit
await cart.clearCart(user.id);
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 1 });
const v1 = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' });
await assert.rejects(orders.advanceOrderForVendor(vendor.id, v1.orderId, 'PACKED'), /Accept the order first/);
await orders.acceptOrder(vendor.id, v1.orderId);
await assert.rejects(orders.rejectOrder(vendor.id, v1.orderId, { reason: 'nope' }), /haven't accepted/);
await assert.rejects(orders.advanceOrderForVendor(vendor.id, v1.orderId, 'SHIPPED'), /Can't move/);
await orders.advanceOrderForVendor(vendor.id, v1.orderId, 'PACKED');
await orders.advanceOrderForVendor(vendor.id, v1.orderId, 'SHIPPED');
assert.equal((await orders.advanceOrderForAdmin(v1.orderId, 'DELIVERED')).status, 'DELIVERED');
await assert.rejects(orders.cancelOrderByAdmin(v1.orderId, { reason: 'too late' }), /can't be cancelled/);
await assert.rejects(orders.getOrderForVendor(otherVendor.id, v1.orderId), /not found/i);

// ---- review moderation: hiding a review takes it out of the product rating ----
const v1Item = (await orders.getOrder(user.id, v1.orderId)).items[0];
await reviews.submitReview(user.id, { orderItemId: v1Item.id, rating: 4, comment: 'good' });
const [queued] = (await reviews.listForAdmin({ search: cheap.name, page: 1, limit: 5 })).items;
assert.equal(queued.status, 'APPROVED');
await reviews.setStatusForAdmin(queued.id, 'REJECTED');
assert.equal((await prisma.product.findUnique({ where: { id: cheap.id } })).reviewCount, 0);
assert.equal((await reviews.listForProduct(cheap.id)).length, 0);
await reviews.setStatusForAdmin(queued.id, 'APPROVED');
assert.equal((await prisma.product.findUnique({ where: { id: cheap.id } })).rating, 4);

await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 3 });
const v2 = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' });
const before = (await variantRow(cheap.variantId)).stock;
assert.equal((await orders.rejectOrder(vendor.id, v2.orderId, { reason: 'out of stock' })).status, 'CANCELLED');
assert.equal((await variantRow(cheap.variantId)).stock, before + 3);

// ---- returns: one open request per order, COD refund is manual, full return → RETURNED ----
assert.ok((await orders.getOrder(user.id, v1.orderId)).returnableUntil, 'delivered order has no return window');
const ret = (orderId, extra = {}) => returns.requestReturn(user.id, { orderId, type: 'RETURN', reason: 'damaged', photoUrls: [], ...extra });
await assert.rejects(ret(v1.orderId, { items: [{ orderItemId: v1Item.id, quantity: v1Item.quantity + 1 }] }), /can still be returned/);
const rq = await ret(v1.orderId);
await assert.rejects(ret(v1.orderId), /already in progress/);
let shelf = (await variantRow(cheap.variantId)).stock;
const rqDone = await returns.complete(rq.id, {});
assert.deepEqual([rqDone.status, rqDone.restocked, rqDone.refundStatus, rqDone.refundAmount], ['COMPLETED', true, 'manual', v1Item.totalPrice]);
assert.equal((await variantRow(cheap.variantId)).stock, shelf + v1Item.quantity);
assert.equal((await orders.getOrder(user.id, v1.orderId)).status, 'RETURNED');
await assert.rejects(ret(v1.orderId), /Only a delivered order/);

// ---- partial return of a couponed online order is refunded pro rata; then manual refunds ----
async function deliveredOnline(lines, couponCode) {
  for (const l of lines) await cart.addItem(user.id, l);
  const placed = await orders.checkout(user, { addressId: address.id, couponCode });
  await webhook('payment.captured', placed.providerOrderId, `pay_${placed.orderNumber}`);
  await orders.acceptOrder(vendor.id, placed.orderId);
  await orders.advanceOrderForVendor(vendor.id, placed.orderId, 'PACKED');
  await orders.advanceOrderForVendor(vendor.id, placed.orderId, 'SHIPPED');
  await orders.advanceOrderForAdmin(placed.orderId, 'DELIVERED');
  return orders.getOrder(user.id, placed.orderId);
}
await prisma.coupon.create({ data: { code: `TEN${tag}`.toUpperCase(), type: 'PERCENT', value: 10 } });
const mixed = await deliveredOnline(
  [{ variantId: cheap.variantId, quantity: 2 }, { variantId: pricey.variantId, quantity: 1 }],
  `TEN${tag}`
);
assert.equal(mixed.amount, 990);
const priceyLine = mixed.items.find((i) => i.variantId === pricey.variantId);
const partial = await ret(mixed.id, { type: 'RETURN', items: [{ orderItemId: priceyLine.id, quantity: 1 }] });
await returns.approve(partial.id, { note: 'pickup booked' });
// 900 of the 1100 subtotal, with the 10% coupon spread across lines: 900 / 1100 × 990
assert.equal((await returns.getForAdmin(partial.id)).suggestedRefund, 810);
shelf = (await variantRow(pricey.variantId)).stock;
const partialDone = await returns.complete(partial.id, { restock: false });
assert.equal(partialDone.restocked, false);
assert.equal((await variantRow(pricey.variantId)).stock, shelf, 'restocked a return marked not to be');
assert.deepEqual([partialDone.refundAmount, partialDone.refundStatus], [810, 'processed']);
assert.equal(refunds.at(-1).amount, 810 * 100);
assert.equal((await orders.getOrder(user.id, mixed.id)).status, 'DELIVERED', 'partial return closed the order');
await assert.rejects(returns.reject(partial.id, { note: 'too late' }), /already completed/);
const restReq = await ret(mixed.id);
await assert.rejects(returns.complete(restReq.id, { refundAmount: 5000 }), /At most ₹990/);

// staff refunds by hand: capped at what's left, partial or the rest
await assert.rejects(payments.refundOrderByAdmin({ orderId: mixed.id, amount: 200, reason: 'goodwill' }), /Only ₹180/);
assert.equal((await payments.refundOrderByAdmin({ orderId: mixed.id, amount: 80, reason: 'goodwill' })).amount, 80);
// a refund made in the Razorpay dashboard arrives by webhook only, then settles
const dashRefund = (event, status) =>
  payments.handleWebhookEvent(Buffer.from('{}'), 'sig', {
    event,
    payload: {
      refund: { entity: { id: `rfnd_dash_${tag}`, payment_id: `pay_${mixed.orderNumber}`, amount: 5050, status } },
      payment: { entity: { id: `pay_${mixed.orderNumber}`, order_id: 'x' } },
    },
  });
await dashRefund('refund.created', 'pending');
await dashRefund('refund.processed', 'processed');
const refundList = await payments.listRefundsForAdmin({ search: mixed.orderNumber, page: 1, limit: 10 });
assert.deepEqual(refundList.items.map((r) => [r.amount, r.status]).sort(), [[50.5, 'processed'], [80, 'processed'], [810, 'processed']]);
assert.equal((await orders.getOrder(user.id, mixed.id)).refunds.length, 3);
assert.equal((await payments.refundOrderByAdmin({ orderId: mixed.id, reason: 'close out' })).amount, 49.5);
await assert.rejects(payments.refundOrderByAdmin({ orderId: mixed.id, reason: 'again' }), /refunded in full/);
// already refunded in full by hand: returning the rest refunds nothing more, and says so
const rest = await returns.complete(restReq.id, {});
assert.deepEqual([rest.refundAmount, rest.refundStatus], [0, 'none']);
assert.equal((await orders.getOrder(user.id, mixed.id)).status, 'RETURNED');

// ---- return window closes ----
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 1 });
const late = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' });
await orders.advanceOrderForAdmin(late.orderId, 'PACKED');
await orders.advanceOrderForAdmin(late.orderId, 'SHIPPED');
await orders.advanceOrderForAdmin(late.orderId, 'DELIVERED');
await prisma.order.update({ where: { id: late.orderId }, data: { deliveredAt: new Date(Date.now() - 30 * 86400_000) } });
await assert.rejects(ret(late.orderId), /within 7 days/);

// ---- reorder ----
const re = await orders.reorder(user.id, v2.orderId);
assert.equal(re.cart.itemCount, 3);
await cart.clearCart(user.id);

// ---- GST: prices include it; quote, order and invoice split it out per rate ----
const gst18 = await catalog.createProduct({ vendorId: vendor.id, category: category.id, name: `Pump ${tag}`, price: 118, stockQty: 10, gstRate: 18, hsnCode: '8413' });
const gst5 = await catalog.createProduct({ vendorId: vendor.id, category: category.id, name: `Pipe ${tag}`, price: 105, stockQty: 10, gstRate: 5 });
assert.deepEqual([gst18.gstRate, gst18.hsnCode], [18, '8413']);
await cart.addItem(user.id, { variantId: gst18.variantId, quantity: 1 });
await cart.addItem(user.id, { variantId: gst5.variantId, quantity: 1 });
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 1 }); // no rate set: no tax line
const q = await orders.quote(user.id);
assert.deepEqual([q.subtotal, q.discount, q.total], [323, 0, 323]);
assert.deepEqual(q.tax, { total: 23, lines: [{ rate: 5, taxable: 100, tax: 5 }, { rate: 18, taxable: 100, tax: 18 }] });
const gstOrder = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' });
const gstDetail = await orders.getOrder(user.id, gstOrder.orderId ?? gstOrder.id);
assert.deepEqual(gstDetail.tax, q.tax);
assert.deepEqual(gstDetail.items.find((i) => i.variantId === gst18.variantId).hsnCode, '8413');
// a later catalogue change never rewrites a placed order's tax
await catalog.updateProduct(gst18.id, { gstRate: 12 });
assert.deepEqual((await orders.getOrder(user.id, gstDetail.id)).tax, q.tax);
await prisma.vendor.update({ where: { id: vendor.id }, data: { gstin: '27ABCDE1234F1Z5' } });
const gstPdf = await renderInvoice(await orders.getOrderForInvoice(gstDetail.id, { userId: user.id }));
// the order email lists each product with quantity and line total, then the order total
const { orderSummaryHtml } = await import('../src/modules/notifications/notifications.service.js');
const notificationsRepo = (await import('../src/modules/notifications/notifications.repository.js')).default;
const summaryHtml = orderSummaryHtml(await notificationsRepo.findOrder(gstDetail.id));
assert.match(summaryHtml, new RegExp(`Pump ${tag}</strong>[\\s\\S]*Qty 1 × ₹118[\\s\\S]*₹323`));
assert.equal(gstPdf.subarray(0, 4).toString(), '%PDF');
// a coupon's discount comes off each line before the tax is worked out
assert.deepEqual(orders.taxBreakup([{ totalPrice: 118, gstRate: 18 }, { totalPrice: 118, gstRate: null }], 118).lines, [{ rate: 18, taxable: 50, tax: 9 }]);

// ---- coupons: first-order and personal coupons, and the offers list ----
const discounts = await import('../src/modules/discounts/discounts.service.js');
const newbie = await prisma.user.create({ data: { firebaseUid: `fbn-${tag}`, email: `n-${tag}@x.in` } });
const welcome = await discounts.createCoupon({ code: `WELCOME${tag}`, type: 'FLAT', value: 50, firstOrderOnly: true, listed: true, description: '₹50 off your first order' });
const mineOnly = await discounts.createCoupon({ code: `JUSTYOU${tag}`, type: 'PERCENT', value: 5, customerContact: newbie.email.toUpperCase() });
assert.equal(mineOnly.customer.id, newbie.id);
await assert.rejects(discounts.createCoupon({ code: `NOBODY${tag}`, type: 'FLAT', value: 5, customerContact: 'ghost@x.in' }), /No customer account/);
await assert.rejects(discounts.validateCoupon(welcome.code, { userId: user.id, cartSubtotal: 500 }), /first order/);
await assert.rejects(discounts.validateCoupon(mineOnly.code, { userId: user.id, cartSubtotal: 500 }), /not found/i);
assert.equal((await discounts.validateCoupon(mineOnly.code, { userId: newbie.id, cartSubtotal: 500 })).id, mineOnly.id);
const offerCodes = async (u) => (await discounts.listOffers(u)).map((o) => o.code);
assert.ok((await offerCodes(newbie.id)).includes(welcome.code) && (await offerCodes(newbie.id)).includes(mineOnly.code));
assert.ok(!(await offerCodes(user.id)).includes(welcome.code), 'first-order offer shown to a repeat customer');
assert.ok(!(await offerCodes(user.id)).includes(mineOnly.code), "someone else's personal coupon listed");
assert.ok(!(await offerCodes(user.id)).includes(`TEN${tag}`.toUpperCase()), 'unlisted coupon in offers');
// buy 2 get 1: every 3 units of one item, 1 free; lines don't pool; a cart that earns nothing is refused
const b2g1 = await discounts.createCoupon({ code: `B2G1${tag}`, type: 'BUY_X_GET_Y', value: 0, buyQty: 2, getQty: 1 });
assert.equal(discounts.calculateDiscount(b2g1, [{ quantity: 7, unitPrice: 100 }, { quantity: 2, unitPrice: 50 }]), 200);
// eligible units pool across lines: 4 units = one set, the cheapest unit goes free
assert.equal(discounts.calculateDiscount(b2g1, [{ quantity: 2, unitPrice: 100 }, { quantity: 2, unitPrice: 50 }]), 50);
assert.throws(() => discounts.calculateDiscount(b2g1, [{ quantity: 2, unitPrice: 100 }]), /Add 1 more eligible item/);
assert.equal(discounts.calculateDiscount({ ...b2g1, maxFreeUnits: 1 }, [{ quantity: 9, unitPrice: 100 }]), 100);
await assert.rejects(discounts.updateCoupon(b2g1.id, { buyQty: null }), /quantities are required/);
await assert.rejects(discounts.updateCoupon(b2g1.id, { type: 'FLAT' }), /more than 0/);

// ---- coupon edge cases: admin input, each validation rule, usage counting, checkout ----
const { createCouponSchema } = await import('../src/modules/discounts/discounts.validation.js');
const bodyOk = (body) => createCouponSchema.safeParse({ body }).success;
assert.ok(bodyOk({ code: 'B1G1', type: 'BUY_X_GET_Y', value: 0, buyQty: 1, getQty: 1 }));
assert.ok(!bodyOk({ code: 'PCT', type: 'PERCENT', value: 101 }), 'percent over 100 accepted');
assert.ok(!bodyOk({ code: 'ZERO', type: 'FLAT', value: 0 }), 'zero flat accepted');
assert.ok(!bodyOk({ code: 'BXGY', type: 'BUY_X_GET_Y', value: 0 }), 'buy-x-get-y without quantities accepted');
assert.ok(!bodyOk({ code: 'BXGY', type: 'BUY_X_GET_Y', value: 0, buyQty: 1, getQty: 0 }), 'get 0 free accepted');
assert.ok(!bodyOk({ code: 'BXGY', type: 'BUY_X_GET_Y', value: 0, buyQty: 1.5, getQty: 1 }), 'fractional quantity accepted');
assert.ok(!bodyOk({ code: 'A B', type: 'FLAT', value: 5 }), 'space in code accepted');
assert.ok(!bodyOk({ code: 'AB', type: 'FLAT', value: 5 }), 'two-letter code accepted');

// codes are unique whatever the case, on create and on rename
await assert.rejects(discounts.createCoupon({ code: b2g1.code.toLowerCase(), type: 'FLAT', value: 5 }), /already exists/);
await assert.rejects(discounts.updateCoupon(welcome.id, { code: b2g1.code.toLowerCase() }), /already exists/);
// percent cap holds on a patch, including a FLAT→PERCENT flip that keeps a big value
await assert.rejects(discounts.updateCoupon(mineOnly.id, { value: 150 }), /at most 100/);
const big = await discounts.createCoupon({ code: `BIG${tag}`, type: 'FLAT', value: 500 });
await assert.rejects(discounts.updateCoupon(big.id, { type: 'PERCENT' }), /at most 100/);

// lookup: any case works; unknown, inactive and expired codes are refused
assert.equal((await discounts.validateCoupon(` ${b2g1.code.toLowerCase()} `, { userId: user.id, cartSubtotal: 500 })).id, b2g1.id);
await assert.rejects(discounts.validateCoupon(`NOPE${tag}`, { userId: user.id, cartSubtotal: 500 }), /not found/i);
await discounts.updateCoupon(big.id, { active: false });
await assert.rejects(discounts.validateCoupon(big.code, { userId: user.id, cartSubtotal: 500 }), /not found/i);
await discounts.updateCoupon(big.id, { active: true, expiresAt: new Date(Date.now() - 60_000) });
await assert.rejects(discounts.validateCoupon(big.code, { userId: user.id, cartSubtotal: 500 }), /expired/);
await discounts.updateCoupon(big.id, { expiresAt: new Date(Date.now() + 86400_000) });
assert.equal((await discounts.validateCoupon(big.code, { userId: user.id, cartSubtotal: 500 })).id, big.id);

// minimum cart value: just under is refused, exactly on it is fine
const min500 = await discounts.createCoupon({ code: `MIN${tag}`, type: 'FLAT', value: 50, minCartValue: 500 });
await assert.rejects(discounts.validateCoupon(min500.code, { userId: user.id, cartSubtotal: 499 }), /Minimum cart value/);
assert.equal((await discounts.validateCoupon(min500.code, { userId: user.id, cartSubtotal: 500 })).id, min500.id);

// discount maths: flat never exceeds the cart, percent rounds to whole rupees, b1g1 on odd qty
const lines = (...qp) => qp.map(([quantity, unitPrice]) => ({ quantity, unitPrice }));
assert.equal(discounts.calculateDiscount({ type: 'FLAT', value: 500 }, lines([1, 100])), 100);
assert.equal(discounts.calculateDiscount({ type: 'PERCENT', value: 10 }, lines([1, 105])), 11);
assert.equal(discounts.calculateDiscount({ type: 'PERCENT', value: 100 }, lines([2, 100])), 200);
const b1g1 = { type: 'BUY_X_GET_Y', value: 0, buyQty: 1, getQty: 1 };
assert.equal(discounts.calculateDiscount(b1g1, lines([3, 100])), 100);
assert.equal(discounts.calculateDiscount(b1g1, lines([2, 100], [2, 40])), 80);
assert.equal(discounts.calculateDiscount({ type: 'BUY_X_GET_Y', value: 0, buyQty: 2, getQty: 2 }, lines([8, 10])), 40);

// a coupon that would take the order under ₹1 is refused at checkout, not placed at ₹0
await cart.clearCart(user.id);
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 1 });
await assert.rejects(orders.checkout(user, { addressId: address.id, paymentMethod: 'COD', couponCode: big.code }), /at least ₹1/);

// buy-x-get-y end to end: quote and order agree; a cart that doesn't qualify is refused
const bogo = await discounts.createCoupon({ code: `BOGO${tag}`, type: 'BUY_X_GET_Y', value: 0, buyQty: 1, getQty: 1, usageLimit: 1, perUserLimit: 1, listed: true });
await assert.rejects(orders.quote(user.id, { couponCode: bogo.code }), /Add 1 more eligible item/);
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 3 }); // 4 in cart
const bq = await orders.quote(user.id, { couponCode: bogo.code });
assert.deepEqual([bq.subtotal, bq.discount, bq.total, bq.couponCode], [400, 200, 200, bogo.code]);
const bogoOrder = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD', couponCode: bogo.code });
assert.equal(bogoOrder.amount, 200);
const bogoStats = (await discounts.listCoupons()).find((c) => c.id === bogo.id);
assert.deepEqual([bogoStats.uses, bogoStats.discountGiven, bogoStats.revenue, bogoStats.buyQty, bogoStats.getQty], [1, 200, 200, 1, 1]);

// usage limits: per customer, then overall; a used-up coupon leaves the offers list
await assert.rejects(discounts.validateCoupon(bogo.code, { userId: user.id, cartSubtotal: 500 }), /usage limit reached|already used/);
await assert.rejects(discounts.validateCoupon(bogo.code, { userId: newbie.id, cartSubtotal: 500 }), /usage limit reached/);
assert.ok(!(await offerCodes(user.id)).includes(bogo.code), 'used-up coupon still offered');
// a used coupon can't be deleted, only switched off; an unused one can
await assert.rejects(discounts.deleteCoupon(bogo.id), /deactivate it instead/);
await discounts.deleteCoupon(min500.id);
await assert.rejects(discounts.validateCoupon(min500.code, { userId: user.id, cartSubtotal: 500 }), /not found/i);

// cancelling the order gives the use back, to the same customer and to the overall limit
await orders.cancelOrderByAdmin(bogoOrder.orderId, { reason: 'coupon check' });
assert.equal((await discounts.validateCoupon(bogo.code, { userId: user.id, cartSubtotal: 500 })).id, bogo.id);
assert.ok((await offerCodes(user.id)).includes(bogo.code), 'released coupon not offered again');

// first order only: a cancelled first order doesn't use up "first order"
const fresh = await prisma.user.create({ data: { firebaseUid: `fbf-${tag}`, email: `f-${tag}@x.in` } });
const freshAddr = await prisma.address.create({
  data: { userId: fresh.id, name: 'Fresh', phone: '9999999998', line1: 'L1', city: 'Pune', state: 'MH', pincode: '411001' },
});
await cart.addItem(fresh.id, { variantId: cheap.variantId, quantity: 2 });
const firstTry = await orders.checkout(fresh, { addressId: freshAddr.id, paymentMethod: 'COD', couponCode: welcome.code });
assert.equal(firstTry.amount, 150);
await assert.rejects(discounts.validateCoupon(welcome.code, { userId: fresh.id, cartSubtotal: 500 }), /first order/);
await orders.cancelOrderByAdmin(firstTry.orderId, { reason: 'coupon check' });
assert.equal((await discounts.validateCoupon(welcome.code, { userId: fresh.id, cartSubtotal: 500 })).id, welcome.id);
assert.ok((await offerCodes(fresh.id)).includes(welcome.code), 'welcome offer hidden after a cancelled first order');

// ---- notifications: lifecycle events land in the centre and on every device; dead tokens pruned ----
const liveToken = `live-token-${tag}-0123456789`;
const deadToken = `dead-token-${tag}-0123456789`;
await notifications.registerDevice(user.id, { fcmToken: liveToken, platform: 'android' });
await notifications.registerDevice(user.id, { fcmToken: deadToken, platform: 'ios' });
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 1 });
const notified = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' });
await settleBackground(); // notifications go out after checkout returns
const confirmPush = pushes.at(-1);
assert.deepEqual(confirmPush.tokens.sort(), [deadToken, liveToken].sort());
assert.equal(confirmPush.message.data.orderId, notified.orderId);
assert.equal(confirmPush.message.data.type, 'ORDER_CONFIRMED');
assert.equal(await prisma.deviceToken.count({ where: { fcmToken: deadToken } }), 0, 'dead token kept');
await orders.cancelOrderByAdmin(notified.orderId, { reason: 'seller out of stock' });
await settleBackground();
assert.match(pushes.at(-1).message.body, /cancelled by IrriKart/);
const centre = await notifications.listMine(user.id, { page: 1, limit: 5 });
assert.deepEqual(centre.items.slice(0, 2).map((n) => n.type), ['ORDER_CANCELLED', 'ORDER_CONFIRMED']);
assert.ok(centre.unread >= 2);
await notifications.markRead(user.id, centre.items[0].id);
assert.equal((await notifications.listMine(user.id, { page: 1, limit: 5 })).unread, centre.unread - 1);
await notifications.markAllRead(user.id);
assert.equal((await notifications.listMine(user.id, { page: 1, limit: 1 })).unread, 0);
await assert.rejects(notifications.markRead(ownerUser.id, centre.items[0].id), /not found/i);
const campaign = await notifications.sendCampaign({ title: 'Monsoon sale', body: '10% off drip kits', link: '/c/drip' }, ownerUser.id);
assert.ok(campaign.recipients >= 1 && campaign.pushSent >= 1);
assert.equal((await notifications.listMine(user.id, { page: 1, limit: 1 })).items[0].type, 'CAMPAIGN');
await notifications.removeDevice(user.id, { fcmToken: liveToken });

// ---- admin console ----
const adminList = await orders.listOrdersForAdmin({ page: 1, limit: 50, search: user.email });
assert.equal(adminList.total, 11); // includes the BOGO coupon order
const detail = await orders.getOrderForAdmin(online.orderId);
assert.equal(detail.payments[0].refunds.length, 1);
const recon = await payments.listPaymentsForAdmin({ page: 1, limit: 50, search: online.orderNumber });
assert.equal(recon.items[0].refunded, 4500);
assert.equal(recon.items[0].needsAttention, false);

// ---- manual stock adjustment can't eat into reserved stock ----
await cart.addItem(user.id, { variantId: cheap.variantId, quantity: 2 });
await orders.checkout(user, { addressId: address.id });
const v = await variantRow(cheap.variantId);
await assert.rejects(inventory.adjustStock(cheap.variantId, { delta: -(v.stock - 1), note: 'x' }, user.id), /reserved/);
await inventory.adjustStock(cheap.variantId, { delta: 10, note: 'received' }, user.id);
assert.equal((await inventory.history(cheap.variantId))[0].note, 'received');
await assert.rejects(catalog.updateProductStock(cheap.id, { stock: 1 }), /reserved/);

// ---- packs: a dozen is its own variant and price, drawing 12 units from the piece variant ----
await cart.clearCart(user.id);
const dripper = await catalog.createProduct({ vendorId: vendor.id, category: category.id, name: `Dripper ${tag}`, price: 10, stockQty: 50 });
let dripperProduct = await catalog.createProductVariant(dripper.id, { unit: 'pack', price: 110, packOfId: dripper.variantId, unitsPerPack: 12, stockQty: 99 });
const dozen = dripperProduct.variants.find((x) => x.packOf);
assert.deepEqual([dozen.packOf.id, dozen.unitsPerPack, dozen.available, dozen.stockQty], [dripper.variantId, 12, 4, 4]);
assert.equal((await variantRow(dozen.id)).stock, 0, 'a pack kept stock of its own');
await assert.rejects(catalog.createProductVariant(dripper.id, { unit: 'carton', price: 1, packOfId: dozen.id, unitsPerPack: 10 }), /another pack/);
await assert.rejects(inventory.adjustStock(dozen.id, { delta: 5, note: 'x' }, user.id), /no stock of its own/);
await assert.rejects(cart.addItem(user.id, { variantId: dozen.id, quantity: 5 }), /Only 4/);
await cart.addItem(user.id, { variantId: dozen.id, quantity: 2 });
const packOrder = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' });
assert.equal((await variantRow(dripper.variantId)).stock, 26);
assert.equal((await orders.getOrder(user.id, packOrder.orderId)).items[0].totalPrice, 220);
dripperProduct = await catalog.getProduct(dripper.id);
assert.equal(dripperProduct.variants.find((x) => x.id === dozen.id).available, 2);
await assert.rejects(catalog.deleteProductVariant(dripper.id, dripper.variantId), /Packs are made of this variant|referenced/);
await orders.cancelOrderByCustomer(user.id, packOrder.orderId, { reason: 'wrong size' });
assert.equal((await variantRow(dripper.variantId)).stock, 50, 'cancelled packs not restocked as units');

// a pack with its own stock (counted in packs): sold and shown as "pack of 4"
await assert.rejects(catalog.createProductVariant(dripper.id, { unit: 'pack', price: 30, stockQty: 5 }), /at least 2/);
dripperProduct = await catalog.createProductVariant(dripper.id, { size: '16mm', unit: 'pack', unitsPerPack: 4, price: 30, stockQty: 5 });
const packOf4 = dripperProduct.variants.find((x) => x.size === '16mm');
assert.deepEqual([packOf4.packOf, packOf4.unitsPerPack, packOf4.available], [null, 4, 5]);
await cart.addItem(user.id, { variantId: packOf4.id, quantity: 2 });
const ownPackOrder = await orders.checkout(user, { addressId: address.id, paymentMethod: 'COD' });
assert.equal((await orders.getOrder(user.id, ownPackOrder.orderId)).items[0].unit, 'pack of 4');
assert.equal((await variantRow(packOf4.id)).stock, 3, 'a pack of its own stock draws packs, not items');
await orders.cancelOrderByCustomer(user.id, ownPackOrder.orderId, { reason: 'wrong size' });
// a pack switched to meter sells one at a time again
await catalog.updateProductVariant(dripper.id, packOf4.id, { unit: 'meter' });
assert.equal((await variantRow(packOf4.id)).unitsPerPack, 1);

// ---- bulk import: re-running it must not duplicate categories, brands or products ----
const catA = await catalog.createCategory({ name: `Valves ${tag}` });
assert.equal((await catalog.createCategory({ name: ` valves ${tag}`.toUpperCase().trim() })).id, catA.id, 'same-name category created twice');
assert.notEqual((await catalog.createCategory({ name: `Valves ${tag}`, parentId: catA.id })).id, catA.id, 'a sub-category may share its parent name');
const brandA = await catalog.createBrand({ name: `Irri ${tag}` });
assert.equal((await catalog.createBrand({ name: `IRRI ${tag}` })).id, brandA.id, 'same-name brand created twice');
const importRow = { vendorId: vendor.id, category: catA.id, name: `Air valve ${tag}`, price: 5, sku: `AV-${tag}` };
await catalog.createProduct(importRow, { strictSku: true });
await assert.rejects(catalog.createProduct(importRow, { strictSku: true }), /already exists/);
// same name, different SKU: a separate product, allowed
await catalog.createProduct({ ...importRow, sku: `AV2-${tag}` }, { strictSku: true });
await assert.rejects(
  catalog.createProduct({ ...importRow, sku: `AV3-${tag}`, variants: [{ price: 6, sku: `AV-${tag}` }] }, { strictSku: true }),
  /AV-.* already exists/,
);

// ---- staff / RBAC ----
const staffUser = await prisma.user.create({ data: { firebaseUid: `fbs-${tag}`, email: `s-${tag}@x.in` } });
const staff = await admin.addStaff({ email: staffUser.email, permissions: ['orders'] });
assert.equal(staff.role, 'SUB_ADMIN');
await assert.rejects(admin.addStaff({ email: ownerUser.email, permissions: ['orders'] }), /already a vendor/);
const gate = (perm, u) => new Promise((resolve) => requirePermission(perm)({ user: u }, {}, (err) => resolve(!err)));
assert.equal(await gate('orders', staff), true);
assert.equal(await gate('catalog', staff), false);
assert.equal(await gate('catalog', { role: 'ADMIN', permissions: [] }), true);
await admin.removeStaff(staff.id);
assert.equal((await prisma.user.findUnique({ where: { id: staff.id } })).role, 'CUSTOMER');

console.log('order flows: OK');
await settleBackground();
await prisma.$disconnect();
process.exit(0);
