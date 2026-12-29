import { logger } from '../config/logger.js';
import { sendFail } from '../utils/envelope.js';
import { AppError } from '../utils/errors.js';

const DB_DOWN_CODES = new Set(['ESOCKET', 'ETIMEOUT', 'ELOGIN', 'ECONNCLOSED', 'ENOTOPEN', 'ECONNRESET']);

export function notFound(req, res) {
  return sendFail(res, 404, 'NOT_FOUND', 'The requested endpoint was not found.', req);
}

// eslint-disable-next-line no-unused-vars
export function errorHandler(err, req, res, _next) {
  if (err instanceof AppError) {
    return sendFail(res, err.status, err.code, err.message, req, err.extra);
  }

  if (err?.type === 'entity.too.large') {
    return sendFail(res, 413, 'VALIDATION_ERROR', 'The request body is too large.', req);
  }
  if (err?.type === 'entity.parse.failed') {
    return sendFail(res, 400, 'VALIDATION_ERROR', 'Invalid JSON body.', req);
  }
  if (err?.name === 'MulterError') {
    return err.code === 'LIMIT_FILE_SIZE'
      ? sendFail(res, 413, 'VALIDATION_ERROR', 'Photo is too large. Maximum size is 1 MB.', req)
      : sendFail(res, 400, 'VALIDATION_ERROR', 'Photo upload was not accepted.', req);
  }
  if (err?.name === 'ZodError') {
    return sendFail(res, 400, 'VALIDATION_ERROR', err.issues?.[0]?.message || 'Validation failed.', req);
  }

  logger.error({
    requestId: req.id,
    method: req.method,
    path: req.originalUrl,
    errName: err?.name,
    errCode: err?.code,
    errMessage: err?.message,
  });

  if (err?.name === 'ConnectionError' || DB_DOWN_CODES.has(err?.code)) {
    return sendFail(
      res,
      503,
      'SERVICE_BUSY',
      'Service is temporarily unavailable. Your progress is saved — please try again.',
      req,
    );
  }

  return sendFail(
    res,
    500,
    'INTERNAL_ERROR',
    'Something went wrong on our side. Your progress is saved.',
    req,
  );
}
