/**
 * Normalized controller catch-block responder.
 * Preserves explicit 4xx statusCode (e.g. 400/403/404/409 from document locks)
 * and Mongoose validation/cast errors instead of collapsing them to 500.
 */
export function sendControllerError(res, error, fallbackMessage, logLabel = 'controller error:') {
  if (error?.statusCode && error.statusCode >= 400 && error.statusCode < 500) {
    return res.status(error.statusCode).json({
      success: false,
      message: error.message || fallbackMessage,
    });
  }
  if (error?.name === 'ValidationError') {
    return res.status(400).json({
      success: false,
      message: 'Validation failed',
      errors: Object.values(error.errors || {}).map((e) => e.message),
    });
  }
  if (error?.name === 'CastError') {
    return res.status(400).json({
      success: false,
      message: 'Invalid identifier provided',
    });
  }
  console.error(logLabel, error);
  return res.status(error?.statusCode || 500).json({
    success: false,
    message: fallbackMessage,
  });
}
