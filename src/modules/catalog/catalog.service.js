import repository from './catalog.repository.js';
import * as inventoryService from '../inventory/inventory.service.js';
import { deleteImage } from '../admin/admin.service.js';
import { storage } from '../../storage/index.js';
import { slugify } from '../../common/utils/slugify.js';
import { BadRequestError, NotFoundError, ConflictError, ForbiddenError } from '../../common/errors/AppError.js';

// the browser uploads the manual straight to storage, so its type and size are checked here
const MAX_MANUAL_BYTES = 10 * 1024 * 1024;
async function assertManual(url) {
  const info = await storage.info(url);
  if (!info || info.contentType !== 'application/pdf' || info.size > MAX_MANUAL_BYTES) {
    throw new BadRequestError('The manual must be a PDF of up to 10MB uploaded here');
  }
}

async function uniqueSlug(base) {
  let slug = base;
  let n = 1;
  while (await repository.getProductBySlug(slug)) {
    slug = `${base}-${++n}`;
  }
  return slug;
}

async function uniqueSku(base) {
  let sku = base;
  let n = 1;
  while (await repository.getVariantBySku(sku)) {
    sku = `${base}-${++n}`;
  }
  return sku;
}

function toCategoryDto(c) {
  return {
    id: c.id,
    slug: c.slug,
    name: c.name,
    blurb: c.blurb ?? '',
    imageUrl: c.imageUrl ?? null,
    // null for a top-level category; sub-categories are one level deep
    parentId: c.parentId ?? null,
    productCount: c._count?.products ?? 0,
  };
}

function toBrandDto(b) {
  return { id: b.id, slug: b.slug, name: b.name, productCount: b._count?.products ?? 0 };
}

/** Units of `variant` that can still be bought — for a pack, whole packs the base variant can fill. */
export function availableUnits(variant) {
  if (variant.packOf) return Math.floor((variant.packOf.stock - variant.packOf.reserved) / variant.unitsPerPack);
  return variant.stock - variant.reserved;
}

/** Which option a variant is, for cart/order lines and invoices: "1½\" · Brown". Null when it has neither. */
export function variantLabel({ size, color }) {
  return [size, color].filter(Boolean).join(' · ') || null;
}

/** How a cart/order line is sold, for display: "piece", "kg", "pack of 4". */
export function unitLabel({ unit, unitsPerPack }) {
  return unit === 'pack' && unitsPerPack > 1 ? `pack of ${unitsPerPack}` : unit;
}

function toVariantDto(v) {
  return {
    id: v.id,
    sku: v.sku,
    size: v.size,
    color: v.color,
    unit: v.unit,
    price: Number(v.price),
    stockQty: v.packOf ? Math.floor(v.packOf.stock / v.unitsPerPack) : v.stock,
    available: availableUnits(v),
    // a pack of another variant: e.g. { id, unit: 'piece' } with unitsPerPack 12 for a dozen
    packOf: v.packOf ? { id: v.packOf.id, unit: v.packOf.unit } : null,
    unitsPerPack: v.unitsPerPack,
  };
}

function toProductDto(p) {
  // variants[0]/images[0] stay the "default" shown outside the PDP (list
  // cards, cart lines, checkout) — untouched by adding more of either, so
  // cart/checkout keep working against whichever variantId they were given
  const variant = p.variants?.[0];
  const image = p.images?.[0];
  const price = variant ? Number(variant.price) : 0;

  return {
    id: p.id,
    // Kept even though `variants` below now carries every option — cart's
    // POST /cart/items and every screen that predates the PDP gallery/variant
    // selector still expects this top-level default id.
    variantId: variant?.id ?? null,
    sku: variant?.sku ?? '',
    slug: p.slug,
    name: p.title,
    vendorId: p.vendorId,
    // seller rating = average of every approved review across the vendor's products
    vendor: p.vendor
      ? {
          id: p.vendor.id,
          storeName: p.vendor.storeName,
          slug: p.vendor.slug,
          rating: p.vendor.rating ?? 0,
          reviewCount: p.vendor.reviewCount ?? 0,
        }
      : null,
    category: p.categoryId,
    categoryName: p.category?.name,
    brandId: p.brandId ?? null,
    brandName: p.brand?.name ?? null,
    image: image?.url ?? null,
    imageUrl: image?.url ?? null,
    displayImageUrl: image?.url ?? null,
    // Full gallery/options — PDP media viewer and variant selector read these;
    // everything else can keep ignoring them.
    images: (p.images ?? []).map((i) => i.url),
    // Admin-only — carries the image id the add/remove-image endpoints need,
    // which the public `images` array (just URLs) deliberately doesn't expose.
    galleryImages: (p.images ?? []).map((i) => ({ id: i.id, url: i.url, position: i.position })),
    videoUrl: p.videoUrl ?? null,
    manualUrl: p.manualUrl ?? null,
    // GST already included in price, e.g. 18 — null until set
    gstRate: p.gstRate == null ? null : Number(p.gstRate),
    hsnCode: p.hsnCode ?? null,
    variants: (p.variants ?? []).map(toVariantDto),
    tagline: p.tagline ?? '',
    description: p.description ?? '',
    features: p.features,
    specs: p.specs ?? [],
    unit: variant?.unit ?? 'piece',
    unitsPerPack: variant?.unitsPerPack ?? 1,
    price,
    rating: p.rating,
    reviewCount: p.reviewCount,
    inStock: p.inStock,
    source: p.source,
    status: p.status,
    stockQty: variant?.stock ?? 0,
    reserved: variant?.reserved ?? 0,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
  };
}

// What the mobile app sees. Derived from the admin DTO rather than built separately
// so the two can't drift; the dropped keys are internal (see docs/app-api-contract.md).
function toPublicProductDto(p) {
  const { status, source, reserved, createdAt, image, displayImageUrl, galleryImages, ...pub } =
    toProductDto(p);
  return pub;
}

// ---- app-facing catalogue (public, live products only) ----

const SORT_ORDER = {
  newest: { createdAt: 'desc' },
  rating: [{ rating: 'desc' }, { reviewCount: 'desc' }],
  // ponytail: popularity = review count, the only per-product engagement signal stored.
  // Switch to units sold (OrderItem sum) once there's enough order volume to mean anything.
  popular: [{ reviewCount: 'desc' }, { rating: 'desc' }],
};

export async function listPublicProducts({ page, limit, sort, ...query }) {
  const filter = { ...query, status: 'PUBLISHED', publicOnly: true };
  const skip = (page - 1) * limit;

  if (sort === 'price_asc' || sort === 'price_desc') {
    // ponytail: in-memory price sort over every matching product — fine for a catalogue
    // of a few thousand rows; move to a denormalised Product.price column past that
    const prices = await repository.listProductPrices(filter);
    const dir = sort === 'price_asc' ? 1 : -1;
    const price = (p) => Number(p.variants[0]?.price ?? 0);
    const pageIds = prices
      .sort((a, b) => dir * (price(a) - price(b)))
      .slice(skip, skip + limit)
      .map((p) => p.id);
    const rows = await repository.listProductsByIds(pageIds);
    const byId = new Map(rows.map((r) => [r.id, r]));
    return {
      items: pageIds.map((id) => byId.get(id)).filter(Boolean).map(toPublicProductDto),
      page,
      limit,
      total: prices.length,
    };
  }

  const [rows, total] = await Promise.all([
    repository.listProducts({ ...filter, orderBy: SORT_ORDER[sort], skip, take: limit }),
    repository.countProducts(filter),
  ]);

  return { items: rows.map(toPublicProductDto), page, limit, total };
}

// a vendor with a Route account that isn't activated yet can't be paid out, so their
// products stay unlisted until it is (see routeStatus on Vendor). The platform's own
// system vendor has no razorpayAccountId and is exempt from this gate.
export function isVendorSellable(vendor) {
  if (!vendor) return false;
  if (!vendor.razorpayAccountId) return true;
  return vendor.status === 'ACTIVE' && vendor.routeStatus === 'activated';
}

// the one rule for "can a customer buy this right now" — catalogue visibility, cart
// adds and checkout all go through it, so an unpublished product or an unpayable
// vendor can't be bought just because it was carted before it was hidden
export function isProductSellable(product, vendor) {
  return product?.status === 'PUBLISHED' && isVendorSellable(vendor);
}

export async function getPublicProduct(idOrSlug) {
  const row = await repository.getProductByIdOrSlug(idOrSlug);
  // a hidden product is indistinguishable from a missing one to the app
  if (!row || !isProductSellable(row, row.vendor)) {
    throw new NotFoundError('Product not found');
  }
  return toPublicProductDto(row);
}

// ---- wishlist / recently viewed (caller's own; hidden products drop out silently) ----

// getPublicProduct's 404 rule without loading the whole product
async function assertPublicProduct(id) {
  const row = await repository.getProductSellability(id);
  if (!row || !isProductSellable(row, row.vendor)) throw new NotFoundError('Product not found');
}

function visibleProducts(rows) {
  return rows
    .map((r) => r.product)
    .filter((p) => isProductSellable(p, p.vendor))
    .map(toPublicProductDto);
}

export async function listWishlist(userId) {
  return visibleProducts(await repository.listWishlist(userId));
}

export async function addToWishlist(userId, productId) {
  await assertPublicProduct(productId);
  await repository.addWishlistItem(userId, productId);
  return listWishlist(userId);
}

export async function removeFromWishlist(userId, productId) {
  await repository.removeWishlistItem(userId, productId);
  return listWishlist(userId);
}

const RECENTLY_VIEWED_LIMIT = 20;

export async function recordView(userId, productId) {
  await assertPublicProduct(productId);
  await repository.recordView(userId, productId);
}

export async function listRecentlyViewed(userId) {
  return visibleProducts(await repository.listRecentlyViewed(userId, RECENTLY_VIEWED_LIMIT));
}

// ---- brands ----

export async function listBrands() {
  return (await repository.listBrands()).map(toBrandDto);
}

async function uniqueSlugForBrand(base) {
  let slug = base;
  let n = 1;
  while (await repository.getBrandBySlug(slug)) {
    slug = `${base}-${++n}`;
  }
  return slug;
}

export async function createBrand({ name }) {
  // same name (any case) is the same brand — a repeated create, e.g. from a bulk import, reuses it
  const existing = await repository.findBrandByName(name.trim());
  if (existing) return toBrandDto(existing);
  const slug = await uniqueSlugForBrand(slugify(name));
  return toBrandDto(await repository.createBrand({ name, slug }));
}

export async function updateBrand(id, { name }) {
  if (!(await repository.getBrandById(id))) throw new NotFoundError('Brand not found');
  return toBrandDto(await repository.updateBrand(id, { name }));
}

export async function deleteBrand(id) {
  if (!(await repository.getBrandById(id))) throw new NotFoundError('Brand not found');
  const result = await repository.deleteBrand(id);
  if (result.blocked) {
    throw new ConflictError(`Brand has ${result.count} product(s) — reassign or delete them first`);
  }
}

// ---- categories ----

export async function listCategories() {
  const rows = await repository.listCategories();
  // a parent's count includes its sub-categories' products, matching what its listing shows
  const nested = new Map();
  for (const c of rows) {
    if (c.parentId) nested.set(c.parentId, (nested.get(c.parentId) ?? 0) + (c._count?.products ?? 0));
  }
  return rows.map((c) => {
    const dto = toCategoryDto(c);
    return { ...dto, productCount: dto.productCount + (nested.get(c.id) ?? 0) };
  });
}

// keeps the tree one level deep: the parent must exist and be top-level, and a
// category that already has sub-categories can't itself be nested
async function checkParent(parentId, { id, hasChildren = false } = {}) {
  if (!parentId) return;
  if (parentId === id) throw new BadRequestError('A category can’t be its own parent');
  const parent = await repository.getCategoryById(parentId);
  if (!parent) throw new BadRequestError('Parent category not found');
  if (parent.parentId) throw new BadRequestError('Sub-categories can only go one level deep');
  if (hasChildren) throw new BadRequestError('This category has sub-categories, so it can’t be nested');
}

export async function createCategory(input) {
  await checkParent(input.parentId);
  // same name (any case) under the same parent is the same category — reuse it, don't add "valves-2"
  const existing = await repository.findCategoryByName(input.name.trim(), input.parentId);
  if (existing) return toCategoryDto(existing);
  const slug = await uniqueSlugForCategory(slugify(input.name));
  const category = await repository.createCategory({
    name: input.name,
    slug,
    blurb: input.blurb ?? null,
    imageUrl: input.imageUrl ?? null,
    parentId: input.parentId ?? null,
  });
  return toCategoryDto(category);
}

async function uniqueSlugForCategory(base) {
  let slug = base;
  let n = 1;
  while (await repository.getCategoryBySlug(slug)) {
    slug = `${base}-${++n}`;
  }
  return slug;
}

export async function updateCategory(id, input) {
  const existing = await repository.getCategoryById(id);
  if (!existing) throw new NotFoundError('Category not found');
  if (input.parentId !== undefined) await checkParent(input.parentId, { id, hasChildren: existing._count.children > 0 });
  const category = await repository.updateCategory(id, {
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.parentId !== undefined ? { parentId: input.parentId } : {}),
    ...(input.blurb !== undefined ? { blurb: input.blurb } : {}),
    ...(input.imageUrl !== undefined ? { imageUrl: input.imageUrl } : {}),
  });

  if (input.imageUrl !== undefined && existing.imageUrl && existing.imageUrl !== input.imageUrl) {
    await deleteImage(existing.imageUrl);
  }

  return toCategoryDto(category);
}

export async function deleteCategory(id) {
  const existing = await repository.getCategoryById(id);
  const result = await repository.deleteCategory(id);
  if (result.blocked) {
    throw new ConflictError(
      result.children
        ? `Category has ${result.children} sub-categor${result.children === 1 ? 'y' : 'ies'} — move or delete them first`
        : `Category has ${result.count} product(s) — move or delete them first`
    );
  }

  if (existing?.imageUrl) await deleteImage(existing.imageUrl);
}

// ---- home banners ----

function toBannerDto(b) {
  return {
    id: b.id,
    eyebrow: b.eyebrow ?? '',
    title: b.title,
    subtitle: b.subtitle ?? '',
    ctaLabel: b.ctaLabel ?? '',
    link: b.link ?? null,
    imageUrl: b.imageUrl ?? null,
    position: b.position,
    active: b.active,
  };
}

// app reads activeOnly; the admin list shows hidden ones too
export async function listBanners({ activeOnly = false } = {}) {
  return (await repository.listBanners({ activeOnly })).map(toBannerDto);
}

export async function createBanner(input) {
  return toBannerDto(await repository.createBanner(input));
}

export async function updateBanner(id, input) {
  const existing = await repository.getBannerById(id);
  if (!existing) throw new NotFoundError('Banner not found');
  const banner = await repository.updateBanner(id, input);
  if (input.imageUrl !== undefined && existing.imageUrl && existing.imageUrl !== input.imageUrl) {
    await deleteImage(existing.imageUrl);
  }
  return toBannerDto(banner);
}

export async function deleteBanner(id) {
  const existing = await repository.getBannerById(id);
  if (!existing) throw new NotFoundError('Banner not found');
  await repository.deleteBanner(id);
  if (existing.imageUrl) await deleteImage(existing.imageUrl);
}

// ---- products ----

export async function listProducts(query) {
  const rows = await repository.listProducts(query);
  return rows.map(toProductDto);
}

export async function getProduct(id, { vendorId } = {}) {
  const row = await repository.getProductById(id);
  if (!row) throw new NotFoundError('Product not found');
  if (vendorId && row.vendorId !== vendorId) throw new ForbiddenError('Not your product');
  return toProductDto(row);
}

// items in one of the variant: a pack holds `unitsPerPack` — its own stock counted in packs,
// or drawn from another variant (packOfId). Piece, meter and kg sell one at a time.
export function packSize(unit, packOfId, unitsPerPack) {
  if (unit !== 'pack' && !packOfId) return 1;
  if (!Number.isInteger(unitsPerPack) || unitsPerPack < 2) throw new BadRequestError('A pack holds at least 2 units');
  return unitsPerPack;
}

function newVariant(v) {
  return {
    size: v.size ?? null,
    color: v.color ?? null,
    unit: v.unit ?? 'piece',
    unitsPerPack: packSize(v.unit, null, v.unitsPerPack),
    price: v.price,
    stock: v.stockQty ?? 0,
    ...(v.weightKg !== undefined ? { weightKg: v.weightKg } : {}),
    ...(v.lengthCm !== undefined ? { lengthCm: v.lengthCm } : {}),
    ...(v.widthCm !== undefined ? { widthCm: v.widthCm } : {}),
    ...(v.heightCm !== undefined ? { heightCm: v.heightCm } : {}),
  };
}

/** The first of `skus` some variant already has, or undefined. */
async function firstTakenSku(skus) {
  const found = await Promise.all(skus.map((sku) => repository.getVariantBySku(sku)));
  return skus.find((_, i) => found[i]);
}

// `strictSku` (bulk import): a SKU the sheet gives that already exists means the row was
// imported before — refuse it rather than save a copy as "SKU-2". Names may repeat; SKUs don't.
export async function createProduct(input, { strictSku = false } = {}) {
  if (strictSku) {
    const taken = await firstTakenSku([input.sku, ...(input.variants ?? []).map((v) => v.sku)].filter(Boolean));
    if (taken) throw new ConflictError(`SKU ${taken} already exists — this product is already in the catalogue`);
  }
  if (input.manualUrl) await assertManual(input.manualUrl);
  const slug = input.slug ? await uniqueSlug(slugify(input.slug)) : await uniqueSlug(slugify(input.name));
  const sku = input.sku ? await uniqueSku(input.sku) : await uniqueSku(slugify(input.name).toUpperCase().slice(0, 20));

  const row = await repository.createProduct({
    product: {
      vendorId: input.vendorId,
      categoryId: input.category,
      title: input.name,
      slug,
      tagline: input.tagline ?? null,
      description: input.description ?? null,
      features: input.features ?? [],
      specs: input.specs ?? [],
      brandId: input.brandId ?? null,
      inStock: input.inStock ?? true,
      status: input.status ?? 'PUBLISHED',
      videoUrl: input.videoUrl ?? null,
      manualUrl: input.manualUrl ?? null,
      gstRate: input.gstRate ?? null,
      hsnCode: input.hsnCode ?? null,
      source: 'admin',
    },
    // first variant from the top-level fields; `input.variants` (spreadsheet import) adds the rest
    variant: [
      { ...newVariant(input), sku },
      ...(await Promise.all(
        (input.variants ?? []).map(async (v, i) => ({ ...newVariant(v), sku: await uniqueSku(v.sku ?? `${sku}-${i + 2}`) }))
      )),
    ],
    imageUrls: [input.imageUrl, ...(input.galleryUrls ?? [])].filter(Boolean),
  });

  await Promise.all(
    row.variants.filter((v) => v.stock > 0).map((v) => inventoryService.recordAdjustment(v.id, v.stock, 'manual'))
  );

  return toProductDto(row);
}

export async function updateProduct(id, input, { vendorId } = {}) {
  const before = await repository.getProductById(id);
  if (!before) throw new NotFoundError('Product not found');
  if (vendorId && before.vendorId !== vendorId) throw new ForbiddenError('Not your product');

  if (input.manualUrl && input.manualUrl !== before.manualUrl) await assertManual(input.manualUrl);
  // first, so a stock value below what's reserved rejects the edit before anything is saved
  if (input.stockQty !== undefined) await setStock(id, input.stockQty);

  // the single-SKU form edits the default variant's unit and pack size
  const first = before.variants[0];
  const unitsPerPack =
    first && (input.unit !== undefined || input.unitsPerPack !== undefined)
      ? packSize(input.unit ?? first.unit, first.packOfId, input.unitsPerPack ?? first.unitsPerPack)
      : undefined;

  const row = await repository.updateProduct(id, {
    product: {
      ...(input.category !== undefined ? { categoryId: input.category } : {}),
      ...(input.name !== undefined ? { title: input.name } : {}),
      ...(input.slug !== undefined ? { slug: input.slug } : {}),
      ...(input.tagline !== undefined ? { tagline: input.tagline } : {}),
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.features !== undefined ? { features: input.features } : {}),
      ...(input.specs !== undefined ? { specs: input.specs } : {}),
      ...(input.brandId !== undefined ? { brandId: input.brandId } : {}),
      ...(input.inStock !== undefined ? { inStock: input.inStock } : {}),
      ...(input.status !== undefined ? { status: input.status } : {}),
      ...(input.videoUrl !== undefined ? { videoUrl: input.videoUrl } : {}),
      ...(input.manualUrl !== undefined ? { manualUrl: input.manualUrl } : {}),
      ...(input.gstRate !== undefined ? { gstRate: input.gstRate } : {}),
      ...(input.hsnCode !== undefined ? { hsnCode: input.hsnCode } : {}),
    },
    variant:
      input.unit !== undefined ||
      unitsPerPack !== undefined ||
      input.price !== undefined ||
      input.weightKg !== undefined ||
      input.lengthCm !== undefined ||
      input.widthCm !== undefined ||
      input.heightCm !== undefined
        ? {
            ...(input.unit !== undefined ? { unit: input.unit } : {}),
            ...(unitsPerPack !== undefined ? { unitsPerPack } : {}),
            ...(input.price !== undefined ? { price: input.price } : {}),
            ...(input.weightKg !== undefined ? { weightKg: input.weightKg } : {}),
            ...(input.lengthCm !== undefined ? { lengthCm: input.lengthCm } : {}),
            ...(input.widthCm !== undefined ? { widthCm: input.widthCm } : {}),
            ...(input.heightCm !== undefined ? { heightCm: input.heightCm } : {}),
          }
        : undefined,
    imageUrl: input.imageUrl,
  });

  const oldImageUrl = before.images?.[0]?.url;
  if (input.imageUrl !== undefined && oldImageUrl && oldImageUrl !== input.imageUrl) {
    await deleteImage(oldImageUrl);
  }
  // a new (or removed) manual replaces the old file in storage
  if (input.manualUrl !== undefined && before.manualUrl && before.manualUrl !== input.manualUrl) {
    await deleteImage(before.manualUrl);
  }

  return toProductDto(row);
}

// admin bulk edit: same fields on many products at once — status, category, brand, stock flag
export async function bulkUpdateProducts({ ids, status, category, brandId, inStock }) {
  const { count } = await repository.bulkUpdateProducts(ids, {
    ...(status !== undefined ? { status } : {}),
    ...(category !== undefined ? { categoryId: category } : {}),
    ...(brandId !== undefined ? { brandId } : {}),
    ...(inStock !== undefined ? { inStock } : {}),
  });
  return { updated: count };
}

export async function updateProductPricing(id, { price }) {
  const row = await repository.updateProduct(id, { product: {}, variant: { price } });
  if (!row) throw new NotFoundError('Product not found');
  return toProductDto(row);
}

// the default (first) variant's stock — the single-SKU product form's stock field
async function setStock(productId, stock) {
  const before = await repository.getProductById(productId);
  if (!before) throw new NotFoundError('Product not found');
  const variant = before.variants[0];
  if (variant) await inventoryService.setStockLevel(variant.id, stock);
}

export async function updateProductStock(id, { stock }) {
  await setStock(id, stock);
  return getProduct(id);
}

export async function deleteProduct(id, { vendorId } = {}) {
  if (vendorId) {
    const existing = await repository.getProductById(id);
    if (!existing) throw new NotFoundError('Product not found');
    if (existing.vendorId !== vendorId) throw new ForbiddenError('Not your product');
  }
  if (await repository.productInUse(id)) {
    throw new ConflictError('This product has orders or reviews — archive it instead of deleting');
  }
  await repository.deleteCartLinesForProduct(id);
  const result = await repository.deleteProduct(id);
  if (result.notFound) throw new NotFoundError('Product not found');
  await Promise.all(result.imageUrls.map(deleteImage));
}

// ---- gallery images (extra angles / in-use shots, beyond the primary image) ----

export async function addProductImage(productId, { url }) {
  const product = await repository.getProductById(productId);
  if (!product) throw new NotFoundError('Product not found');
  await repository.addProductImage(productId, url);
  return getProduct(productId);
}

export async function removeProductImage(productId, imageId) {
  const image = await repository.getImageById(imageId);
  if (!image || image.productId !== productId) throw new NotFoundError('Image not found');
  await repository.deleteImageById(imageId);
  await deleteImage(image.url);
  return getProduct(productId);
}

// ---- variants (size/pack options, beyond the primary one createProduct makes) ----

// a pack draws on a non-pack variant of the same product, in units of at least 2
async function checkPackOf(product, { packOfId, unitsPerPack }, { id } = {}) {
  if (!packOfId) return;
  const base = product.variants.find((v) => v.id === packOfId);
  if (!base || base.id === id) throw new BadRequestError('Pick another variant of this product to pack');
  if (base.packOfId) throw new BadRequestError('A pack can’t be made of another pack');
  if (id && product.variants.some((v) => v.packOfId === id)) {
    throw new BadRequestError('Other packs are made of this variant, so it can’t become a pack');
  }
  if (!Number.isInteger(unitsPerPack) || unitsPerPack < 2) throw new BadRequestError('A pack holds at least 2 units');
}

export async function createProductVariant(productId, input) {
  const product = await repository.getProductById(productId);
  if (!product) throw new NotFoundError('Product not found');

  await checkPackOf(product, input);
  const sku = input.sku ? await uniqueSku(input.sku) : await uniqueSku(`${product.variants[0]?.sku ?? productId}-V`);
  const variant = await repository.createVariant(productId, {
    sku,
    size: input.size ?? null,
    color: input.color ?? null,
    unit: input.unit ?? 'piece',
    price: input.price,
    stock: input.packOfId ? 0 : (input.stockQty ?? 0),
    packOfId: input.packOfId ?? null,
    unitsPerPack: packSize(input.unit, input.packOfId, input.unitsPerPack),
    ...(input.weightKg !== undefined ? { weightKg: input.weightKg } : {}),
    ...(input.lengthCm !== undefined ? { lengthCm: input.lengthCm } : {}),
    ...(input.widthCm !== undefined ? { widthCm: input.widthCm } : {}),
    ...(input.heightCm !== undefined ? { heightCm: input.heightCm } : {}),
  });

  if (variant.stock > 0) {
    await inventoryService.recordAdjustment(variant.id, variant.stock, 'manual');
  }

  return getProduct(productId);
}

export async function updateProductVariant(productId, variantId, input) {
  const variant = await repository.getVariantById(variantId);
  if (!variant || variant.productId !== productId) throw new NotFoundError('Variant not found');

  let pack = {};
  if (input.packOfId !== undefined || input.unitsPerPack !== undefined || input.unit !== undefined) {
    const packOfId = input.packOfId !== undefined ? input.packOfId : variant.packOfId;
    const unitsPerPack = packSize(input.unit ?? variant.unit, packOfId, input.unitsPerPack ?? variant.unitsPerPack);
    await checkPackOf(await repository.getProductById(productId), { packOfId, unitsPerPack }, { id: variantId });
    // turning a stocked variant into a pack would strand its stock and reservations
    if (packOfId && !variant.packOfId && (variant.stock > 0 || variant.reserved > 0)) {
      throw new BadRequestError('Set this variant’s stock to 0 before making it a pack');
    }
    pack = { packOfId, unitsPerPack };
  }

  if (input.stockQty !== undefined) await inventoryService.setStockLevel(variantId, input.stockQty);

  await repository.updateVariant(variantId, {
    ...pack,
    ...(input.size !== undefined ? { size: input.size } : {}),
    ...(input.color !== undefined ? { color: input.color } : {}),
    ...(input.unit !== undefined ? { unit: input.unit } : {}),
    ...(input.price !== undefined ? { price: input.price } : {}),
    ...(input.weightKg !== undefined ? { weightKg: input.weightKg } : {}),
    ...(input.lengthCm !== undefined ? { lengthCm: input.lengthCm } : {}),
    ...(input.widthCm !== undefined ? { widthCm: input.widthCm } : {}),
    ...(input.heightCm !== undefined ? { heightCm: input.heightCm } : {}),
  });

  return getProduct(productId);
}

export async function deleteProductVariant(productId, variantId) {
  const variant = await repository.getVariantById(variantId);
  if (!variant || variant.productId !== productId) throw new NotFoundError('Variant not found');

  const product = await repository.getProductById(productId);
  if (product.variants.length <= 1) {
    throw new ConflictError('Cannot delete a product\'s only variant');
  }
  if (await repository.variantInUse(variantId)) {
    throw new ConflictError('Variant is referenced by a cart or past order — cannot delete');
  }
  if (product.variants.some((v) => v.packOfId === variantId)) {
    throw new ConflictError('Packs are made of this variant — delete them first');
  }

  await repository.deleteVariant(variantId);
  return getProduct(productId);
}

// ---- stats ----

export async function getStats() {
  const raw = await repository.getStatsRaw();
  const prices = raw.variants.map((v) => Number(v.price));
  const inventoryValue = raw.variants.reduce((sum, v) => sum + Number(v.price) * v.stock, 0);
  const averagePrice = prices.length ? prices.reduce((sum, p) => sum + p, 0) / prices.length : 0;

  return {
    totalProducts: raw.totalProducts,
    activeProducts: raw.activeProducts,
    adminProducts: raw.adminProducts,
    seedProducts: raw.seedProducts,
    outOfStock: raw.outOfStock,
    categories: raw.categoryCount,
    inventoryValue,
    averagePrice,
    byCategory: raw.categories.map((c) => ({ id: c.id, name: c.name, count: c._count.products })),
    recentlyUpdated: raw.recentlyUpdated.map(toProductDto),
  };
}
