import { Router } from 'express';
import { authenticate } from '../middleware/auth.js';
import {
  getProductById,
  listProducts,
  listSchemes,
} from '../repositories/workspaceRepo.js';
import { asyncHandler, sendFail, sendOk } from '../utils/envelope.js';
import { mapProduct, mapScheme } from '../utils/format.js';

export const productsRouter = Router();
export const schemesRouter = Router();

/** GET /api/v1/products?brand=&q= */
productsRouter.get(
  '/',
  authenticate,
  asyncHandler(async (req, res) => {
    const brand = req.query.brand ? String(req.query.brand).trim().slice(0, 60) : null;
    const q = req.query.q ? String(req.query.q).trim().slice(0, 100) : null;
    const rows = await listProducts({ brand, q });
    return sendOk(res, rows.map(mapProduct));
  }),
);

/** GET /api/v1/products/:id */
productsRouter.get(
  '/:id',
  authenticate,
  asyncHandler(async (req, res) => {
    const id = String(req.params.id || '').trim();
    const row = await getProductById(id);
    if (!row) {
      return sendFail(res, 404, 'PRODUCT_NOT_FOUND', 'Product not found.', req);
    }
    return sendOk(res, mapProduct(row));
  }),
);

/** GET /api/v1/schemes?productId= */
schemesRouter.get(
  '/',
  authenticate,
  asyncHandler(async (_req, res) => {
    const rows = await listSchemes();
    return sendOk(res, rows.map(mapScheme));
  }),
);
