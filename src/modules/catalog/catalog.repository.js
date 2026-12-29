import { prisma } from '../../config/db.js';

const productInclude = {
  category: true,
  brand: true,
  vendor: {
    select: {
      id: true,
      storeName: true,
      slug: true,
      status: true,
      razorpayAccountId: true,
      routeStatus: true,
      rating: true,
      reviewCount: true,
    },
  },
  // full lists — the DTO still treats variants[0]/images[0] as the default
  // shown outside the PDP, but the PDP gallery/variant selector needs the rest
  variants: { orderBy: { id: 'asc' }, include: { packOf: true } },
  images: { orderBy: { position: 'asc' } },
};

// a vendor with a Route account not yet activated can't be paid out — see
// catalog.service.js's isVendorSellable, which this mirrors at the query level
const publicVendorGate = {
  OR: [{ vendor: { razorpayAccountId: null } }, { vendor: { status: 'ACTIVE', routeStatus: 'activated' } }],
};

// shared by the admin list (no `status` filter) and the app list (PUBLISHED only),
// so a change to what "search" means can't drift between the two. Built as an AND of
// independent clauses (not a flat object) so publicOnly's OR and search's OR never
// collide by overwriting each other's `OR` key.
function productWhere({
  search,
  categoryId,
  status,
  vendorId,
  publicOnly,
  brandId,
  minPrice,
  maxPrice,
  minRating,
  inStock,
} = {}) {
  const clauses = [];
  if (vendorId) clauses.push({ vendorId });
  // a parent category's listing includes its sub-categories' products
  if (categoryId) clauses.push({ OR: [{ categoryId }, { category: { parentId: categoryId } }] });
  if (brandId) clauses.push({ brandId });
  if (status) clauses.push({ status });
  if (publicOnly) clauses.push(publicVendorGate);
  if (minRating !== undefined) clauses.push({ rating: { gte: minRating } });
  if (inStock) clauses.push({ inStock: true, variants: { some: { stock: { gt: 0 } } } });
  if (minPrice !== undefined || maxPrice !== undefined) {
    clauses.push({
      variants: {
        some: {
          price: {
            ...(minPrice !== undefined ? { gte: minPrice } : {}),
            ...(maxPrice !== undefined ? { lte: maxPrice } : {}),
          },
        },
      },
    });
  }
  if (search) {
    clauses.push({
      OR: [
        { title: { contains: search, mode: 'insensitive' } },
        { slug: { contains: search, mode: 'insensitive' } },
        { variants: { some: { sku: { contains: search, mode: 'insensitive' } } } },
      ],
    });
  }
  return clauses.length ? { AND: clauses } : {};
}

export default {
  // ---- categories ----

  listCategories() {
    return prisma.category.findMany({
      orderBy: { name: 'asc' },
      include: { _count: { select: { products: true } } },
    });
  },

  getCategoryById(id) {
    return prisma.category.findUnique({ where: { id }, include: { _count: { select: { children: true } } } });
  },

  getCategoryBySlug(slug) {
    return prisma.category.findUnique({ where: { slug } });
  },

  /** case-insensitive, under the same parent (null = top level) */
  findCategoryByName(name, parentId) {
    return prisma.category.findFirst({
      where: { name: { equals: name, mode: 'insensitive' }, parentId: parentId ?? null },
      orderBy: { id: 'asc' },
    });
  },

  createCategory(data) {
    return prisma.category.create({ data });
  },

  updateCategory(id, data) {
    return prisma.category.update({ where: { id }, data });
  },

  async deleteCategory(id) {
    const count = await prisma.product.count({ where: { categoryId: id } });
    if (count > 0) return { blocked: true, count };
    const children = await prisma.category.count({ where: { parentId: id } });
    if (children > 0) return { blocked: true, children };
    await prisma.category.delete({ where: { id } });
    return { blocked: false };
  },

  // ---- products ----

  listProducts({ skip, take, orderBy = { updatedAt: 'desc' }, ...filter } = {}) {
    return prisma.product.findMany({
      where: productWhere(filter),
      include: productInclude,
      orderBy,
      ...(skip !== undefined ? { skip } : {}),
      ...(take !== undefined ? { take } : {}),
    });
  },

  countProducts(filter = {}) {
    return prisma.product.count({ where: productWhere(filter) });
  },

  // price sort input: every matching product's id + default (first) variant price.
  // Prisma can't orderBy a related row's column, so the caller sorts these in memory.
  listProductPrices(filter = {}) {
    return prisma.product.findMany({
      where: productWhere(filter),
      select: { id: true, variants: { select: { price: true }, orderBy: { id: 'asc' }, take: 1 } },
    });
  },

  listProductsByIds(ids) {
    return prisma.product.findMany({ where: { id: { in: ids } }, include: productInclude });
  },

  bulkUpdateProducts(ids, data) {
    return prisma.product.updateMany({ where: { id: { in: ids } }, data });
  },

  // ---- brands ----

  listBrands() {
    return prisma.brand.findMany({
      orderBy: { name: 'asc' },
      include: { _count: { select: { products: true } } },
    });
  },

  getBrandById(id) {
    return prisma.brand.findUnique({ where: { id } });
  },

  getBrandBySlug(slug) {
    return prisma.brand.findUnique({ where: { slug } });
  },

  findBrandByName(name) {
    return prisma.brand.findFirst({
      where: { name: { equals: name, mode: 'insensitive' } },
      orderBy: { id: 'asc' },
      include: { _count: { select: { products: true } } },
    });
  },

  createBrand(data) {
    return prisma.brand.create({ data, include: { _count: { select: { products: true } } } });
  },

  updateBrand(id, data) {
    return prisma.brand.update({ where: { id }, data, include: { _count: { select: { products: true } } } });
  },

  async deleteBrand(id) {
    const count = await prisma.product.count({ where: { brandId: id } });
    if (count > 0) return { blocked: true, count };
    await prisma.brand.delete({ where: { id } });
    return { blocked: false };
  },

  // ---- home banners ----

  listBanners({ activeOnly = false } = {}) {
    return prisma.banner.findMany({
      where: activeOnly ? { active: true } : {},
      orderBy: [{ position: 'asc' }, { createdAt: 'asc' }],
    });
  },

  getBannerById(id) {
    return prisma.banner.findUnique({ where: { id } });
  },

  createBanner(data) {
    return prisma.banner.create({ data });
  },

  updateBanner(id, data) {
    return prisma.banner.update({ where: { id }, data });
  },

  deleteBanner(id) {
    return prisma.banner.delete({ where: { id } });
  },

  // ---- wishlist / recently viewed ----

  listWishlist(userId) {
    return prisma.wishlistItem.findMany({
      where: { userId },
      include: { product: { include: productInclude } },
      orderBy: { createdAt: 'desc' },
    });
  },

  addWishlistItem(userId, productId) {
    // one INSERT … ON CONFLICT DO NOTHING; upsert would take several round trips
    return prisma.wishlistItem.createMany({ data: [{ userId, productId }], skipDuplicates: true });
  },

  removeWishlistItem(userId, productId) {
    return prisma.wishlistItem.deleteMany({ where: { userId, productId } });
  },

  // one row per (user, product) — re-viewing moves it to the top instead of duplicating
  recordView(userId, productId) {
    return prisma.$transaction([
      prisma.recentlyViewed.deleteMany({ where: { userId, productId } }),
      prisma.recentlyViewed.create({ data: { userId, productId } }),
    ]);
  },

  listRecentlyViewed(userId, take) {
    return prisma.recentlyViewed.findMany({
      where: { userId },
      include: { product: { include: productInclude } },
      orderBy: { viewedAt: 'desc' },
      take,
    });
  },

  getProductById(id) {
    return prisma.product.findUnique({ where: { id }, include: productInclude });
  },

  // only what isProductSellable needs
  getProductSellability(id) {
    return prisma.product.findUnique({
      where: { id },
      select: { status: true, vendor: { select: { status: true, razorpayAccountId: true, routeStatus: true } } },
    });
  },

  getProductByIdOrSlug(idOrSlug) {
    return prisma.product.findFirst({
      where: { OR: [{ id: idOrSlug }, { slug: idOrSlug }] },
      include: productInclude,
    });
  },

  getProductBySlug(slug) {
    return prisma.product.findUnique({ where: { slug } });
  },

  getVariantBySku(sku) {
    return prisma.productVariant.findUnique({ where: { sku } });
  },

  /** imageUrls[0] becomes the primary image; the rest follow it in the gallery. */
  createProduct({ product, variant, imageUrls }) {
    return prisma.product.create({
      data: {
        ...product,
        variants: { create: variant },
        images: { create: imageUrls.map((url, position) => ({ url, position })) },
      },
      include: productInclude,
    });
  },

  async updateProduct(id, { product, variant, imageUrl }) {
    const existing = await prisma.product.findUnique({
      where: { id },
      // primary = lowest position; unordered, take:1 could pick a gallery photo
      include: { variants: { take: 1 }, images: { take: 1, orderBy: { position: 'asc' } } },
    });
    if (!existing) return null;

    await prisma.$transaction([
      prisma.product.update({ where: { id }, data: product }),
      ...(variant && existing.variants[0]
        ? [prisma.productVariant.update({ where: { id: existing.variants[0].id }, data: variant })]
        : []),
      ...(imageUrl === null && existing.images[0]
        ? [prisma.productImage.delete({ where: { id: existing.images[0].id } })]
        : []),
      ...(imageUrl && existing.images[0]
        ? [prisma.productImage.update({ where: { id: existing.images[0].id }, data: { url: imageUrl } })]
        : []),
      ...(imageUrl && !existing.images[0]
        ? [prisma.productImage.create({ data: { productId: id, url: imageUrl, position: 0 } })]
        : []),
    ]);

    return prisma.product.findUnique({ where: { id }, include: productInclude });
  },

  // ---- gallery images (beyond the single primary image createProduct/updateProduct manage) ----

  async addProductImage(productId, url) {
    const count = await prisma.productImage.count({ where: { productId } });
    return prisma.productImage.create({ data: { productId, url, position: count } });
  },

  getImageById(imageId) {
    return prisma.productImage.findUnique({ where: { id: imageId } });
  },

  deleteImageById(imageId) {
    return prisma.productImage.delete({ where: { id: imageId } });
  },

  // ---- additional variants (size/pack options beyond the primary one createProduct makes) ----

  createVariant(productId, data) {
    return prisma.productVariant.create({ data: { productId, ...data } });
  },

  getVariantById(variantId) {
    return prisma.productVariant.findUnique({ where: { id: variantId } });
  },

  updateVariant(variantId, data) {
    return prisma.productVariant.update({ where: { id: variantId }, data });
  },

  // a variant referenced by any order/cart line is kept forever for history —
  // block the delete instead of orphaning those rows
  async variantInUse(variantId) {
    const [cartCount, orderCount] = await Promise.all([
      prisma.cartItem.count({ where: { variantId } }),
      prisma.orderItem.count({ where: { variantId } }),
    ]);
    return cartCount > 0 || orderCount > 0;
  },

  // same rule at product level — order lines and reviews are history and block deletion
  async productInUse(productId) {
    const [lines, reviews] = await Promise.all([
      prisma.orderItem.count({ where: { variant: { productId } } }),
      prisma.review.count({ where: { productId } }),
    ]);
    return lines > 0 || reviews > 0;
  },

  // cart lines are just intent — drop them so the product can go
  deleteCartLinesForProduct(productId) {
    return prisma.cartItem.deleteMany({ where: { variant: { productId } } });
  },

  deleteVariant(variantId) {
    return prisma.productVariant.delete({ where: { id: variantId } });
  },

  async deleteProduct(id) {
    const existing = await prisma.product.findUnique({
      where: { id },
      select: { manualUrl: true, images: { select: { url: true } } },
    });
    if (!existing) return { notFound: true };
    await prisma.product.delete({ where: { id } });
    // the manual PDF is cleaned up alongside the photos
    return { imageUrls: [...existing.images.map((i) => i.url), existing.manualUrl].filter(Boolean) };
  },

  // ---- stats ----

  async getStatsRaw() {
    const [
      totalProducts,
      activeProducts,
      adminProducts,
      seedProducts,
      outOfStock,
      categoryCount,
      categories,
      variants,
      recentlyUpdated,
    ] = await Promise.all([
      prisma.product.count(),
      prisma.product.count({ where: { status: 'PUBLISHED' } }),
      prisma.product.count({ where: { source: 'admin' } }),
      prisma.product.count({ where: { source: 'seed' } }),
      prisma.product.count({ where: { variants: { none: { stock: { gt: 0 } } } } }),
      prisma.category.count(),
      prisma.category.findMany({
        orderBy: { name: 'asc' },
        include: { _count: { select: { products: true } } },
      }),
      prisma.productVariant.findMany({ select: { price: true, stock: true } }),
      prisma.product.findMany({ include: productInclude, orderBy: { updatedAt: 'desc' }, take: 5 }),
    ]);

    return {
      totalProducts,
      activeProducts,
      adminProducts,
      seedProducts,
      outOfStock,
      categoryCount,
      categories,
      variants,
      recentlyUpdated,
    };
  },
};
