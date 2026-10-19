export function notFound(req, res) { res.status(404).json({ error: { code: 'NOT_FOUND', message: 'The requested resource was not found.' } }); }
export function errorHandler(err, req, res, next) {
  const status = Number(err.status) || 500;
  if (status >= 500) console.error(JSON.stringify({ level: 'error', message: err.message, path: req.path, requestId: req.id }));
  res.status(status).json({ error: { code: err.code || 'INTERNAL_ERROR', message: status >= 500 ? 'An unexpected error occurred.' : err.message } });
}
