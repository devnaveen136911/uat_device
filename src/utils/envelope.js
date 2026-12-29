export function sendOk(res, data, status = 200) {
  return res.status(status).json({ ok: true, data });
}

export function sendFail(res, status, code, message, req, extra = {}) {
  return res.status(status).json({
    ok: false,
    code,
    message,
    ...(req?.id ? { requestId: req.id } : {}),
    ...extra,
  });
}

export const asyncHandler = (fn) => (req, res, next) =>
  Promise.resolve(fn(req, res, next)).catch(next);
