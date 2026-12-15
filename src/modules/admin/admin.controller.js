import * as service from './admin.service.js';
import * as catalogService from '../catalog/catalog.service.js';
import { asyncHandler } from '../../common/utils/asyncHandler.js';
import { BadRequestError } from '../../common/errors/AppError.js';

export const uploadImage = asyncHandler(async (req, res) => {
  if (!req.file) throw new BadRequestError('No file uploaded (field name: "file")');

  const { url } = await service.uploadImage({
    buffer: req.file.buffer,
    mimeType: req.file.mimetype,
  });

  res.status(201).json({ success: true, data: { url } });
});

// no file in this request: it returns a signed URL the browser uploads the PDF to
export const createPdfUpload = asyncHandler(async (req, res) => {
  const data = await service.createPdfUploadUrl();
  res.status(201).json({ success: true, data });
});

export const getStats = asyncHandler(async (req, res) => {
  const data = await catalogService.getStats();
  res.json({ success: true, data });
});

// ---- products ----

export const listProducts = asyncHandler(async (req, res) => {
  const { search, category, vendorId, status } = req.validated.query;
  const data = await catalogService.listProducts({ search, categoryId: category, vendorId, status });
  res.json({ success: true, data });
});

export const bulkUpdateProducts = asyncHandler(async (req, res) => {
  const data = await catalogService.bulkUpdateProducts(req.validated.body);
  res.json({ success: true, data });
});

export const getProduct = asyncHandler(async (req, res) => {
  const data = await catalogService.getProduct(req.params.id);
  res.json({ success: true, data });
});

export const createProduct = asyncHandler(async (req, res) => {
  const data = await catalogService.createProduct(req.validated.body);
  res.status(201).json({ success: true, data });
});

// One row failing (duplicate SKU, deleted category) mustn't sink the rest of the
// batch, so each is created on its own and reported back by its index.
export const importProducts = asyncHandler(async (req, res) => {
  const results = [];
  for (const [index, input] of req.validated.body.products.entries()) {
    try {
      const product = await catalogService.createProduct(input, { strictSku: true });
      results.push({ index, ok: true, id: product.id });
    } catch (err) {
      results.push({ index, ok: false, error: err.message });
    }
  }
  res.status(201).json({ success: true, data: { results } });
});

export const updateProduct = asyncHandler(async (req, res) => {
  const data = await catalogService.updateProduct(req.params.id, req.validated.body);
  res.json({ success: true, data });
});

export const updateProductPricing = asyncHandler(async (req, res) => {
  const data = await catalogService.updateProductPricing(req.params.id, req.validated.body);
  res.json({ success: true, data });
});

export const updateProductStock = asyncHandler(async (req, res) => {
  const data = await catalogService.updateProductStock(req.params.id, req.validated.body);
  res.json({ success: true, data });
});

export const deleteProduct = asyncHandler(async (req, res) => {
  await catalogService.deleteProduct(req.params.id);
  res.status(204).send();
});

// ---- product gallery images ----

export const addProductImage = asyncHandler(async (req, res) => {
  const data = await catalogService.addProductImage(req.params.id, req.validated.body);
  res.status(201).json({ success: true, data });
});

export const removeProductImage = asyncHandler(async (req, res) => {
  const data = await catalogService.removeProductImage(req.params.id, req.params.imageId);
  res.json({ success: true, data });
});

// ---- product variants ----

export const createVariant = asyncHandler(async (req, res) => {
  const data = await catalogService.createProductVariant(req.params.id, req.validated.body);
  res.status(201).json({ success: true, data });
});

export const updateVariant = asyncHandler(async (req, res) => {
  const data = await catalogService.updateProductVariant(
    req.params.id,
    req.params.variantId,
    req.validated.body
  );
  res.json({ success: true, data });
});

export const deleteVariant = asyncHandler(async (req, res) => {
  const data = await catalogService.deleteProductVariant(req.params.id, req.params.variantId);
  res.json({ success: true, data });
});

// ---- categories ----

export const listCategories = asyncHandler(async (req, res) => {
  const data = await catalogService.listCategories();
  res.json({ success: true, data });
});

export const createCategory = asyncHandler(async (req, res) => {
  const data = await catalogService.createCategory(req.validated.body);
  res.status(201).json({ success: true, data });
});

export const updateCategory = asyncHandler(async (req, res) => {
  const data = await catalogService.updateCategory(req.params.id, req.validated.body);
  res.json({ success: true, data });
});

export const deleteCategory = asyncHandler(async (req, res) => {
  await catalogService.deleteCategory(req.params.id);
  res.status(204).send();
});

// ---- brands ----

export const listBrands = asyncHandler(async (req, res) => {
  const data = await catalogService.listBrands();
  res.json({ success: true, data });
});

export const createBrand = asyncHandler(async (req, res) => {
  const data = await catalogService.createBrand(req.validated.body);
  res.status(201).json({ success: true, data });
});

export const updateBrand = asyncHandler(async (req, res) => {
  const data = await catalogService.updateBrand(req.params.id, req.validated.body);
  res.json({ success: true, data });
});

export const deleteBrand = asyncHandler(async (req, res) => {
  await catalogService.deleteBrand(req.params.id);
  res.status(204).send();
});

// ---- home banners ----

export const listBanners = asyncHandler(async (req, res) => {
  const data = await catalogService.listBanners();
  res.json({ success: true, data });
});

export const createBanner = asyncHandler(async (req, res) => {
  const data = await catalogService.createBanner(req.validated.body);
  res.status(201).json({ success: true, data });
});

export const updateBanner = asyncHandler(async (req, res) => {
  const data = await catalogService.updateBanner(req.params.id, req.validated.body);
  res.json({ success: true, data });
});

export const deleteBanner = asyncHandler(async (req, res) => {
  await catalogService.deleteBanner(req.params.id);
  res.status(204).send();
});

// ---- staff ----

export const listStaff = asyncHandler(async (req, res) => {
  const data = await service.listStaff();
  res.json({ success: true, data });
});

export const addStaff = asyncHandler(async (req, res) => {
  const data = await service.addStaff(req.validated.body);
  res.status(201).json({ success: true, data });
});

export const updateStaff = asyncHandler(async (req, res) => {
  const data = await service.updateStaff(req.params.id, req.validated.body);
  res.json({ success: true, data });
});

export const removeStaff = asyncHandler(async (req, res) => {
  await service.removeStaff(req.params.id);
  res.status(204).send();
});

// ---- customers ----

export const listCustomers = asyncHandler(async (req, res) => {
  const data = await service.listCustomers(req.validated.query);
  res.json({ success: true, data });
});

export const getCustomer = asyncHandler(async (req, res) => {
  const data = await service.getCustomer(req.params.id);
  res.json({ success: true, data });
});

export const setCustomerStatus = asyncHandler(async (req, res) => {
  const data = await service.setCustomerStatus(req.params.id, req.validated.body.status);
  res.json({ success: true, data });
});
