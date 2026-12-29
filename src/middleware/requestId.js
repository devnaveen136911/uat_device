import { makeUuid } from '../utils/crypto.js';
import { logger } from '../config/logger.js';

/** Assigns/echoes X-Request-Id UUID on every request and logs completion cleanly. */
export function requestId(req, res, next) {
  const incoming = req.get('X-Request-Id');
  const id = incoming && /^[A-Za-z0-9_-]{4,80}$/.test(incoming) ? incoming : makeUuid();
  req.id = id;
  res.setHeader('X-Request-Id', id);

  const startedAt = Date.now();
  res.on('finish', () => {
    logger.info({
      requestId: id,
      method: req.method,
      path: req.originalUrl,
      status: res.statusCode,
      ms: Date.now() - startedAt,
      retailerCode: req.retailer?.retailerCode || undefined,
    });
  });

  next();
}
