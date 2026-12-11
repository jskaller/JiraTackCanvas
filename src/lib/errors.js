import crypto from 'node:crypto';

export const ERROR_CODES = {
  BAD_REQUEST: 'BAD_REQUEST',
  TOKEN_INVALID: 'TOKEN_INVALID',
  TOKEN_EXPIRED: 'TOKEN_EXPIRED',
  INSUFFICIENT_SCOPE: 'INSUFFICIENT_SCOPE',
  LICENSE_INACTIVE: 'LICENSE_INACTIVE',
  NO_CANVAS_ACCESS: 'NO_CANVAS_ACCESS',
  CANVAS_NOT_EMPTY: 'CANVAS_NOT_EMPTY',
  PAIRING_LIMIT: 'PAIRING_LIMIT',
  CAPACITY_EXCEEDED: 'CAPACITY_EXCEEDED',
  NOT_FOUND: 'NOT_FOUND',
  PROJECT_DISABLED: 'PROJECT_DISABLED',
  NO_CONTAINER: 'NO_CONTAINER',
  CONTAINER_MISMATCH: 'CONTAINER_MISMATCH',
  CONTAINER_MISSING: 'CONTAINER_MISSING',
  VALIDATION_ERROR: 'VALIDATION_ERROR',
  UPGRADE_REQUIRED: 'UPGRADE_REQUIRED',
  RATE_LIMITED: 'RATE_LIMITED',
  PAYLOAD_TOO_LARGE: 'PAYLOAD_TOO_LARGE',
  REGISTRY_UNAVAILABLE: 'REGISTRY_UNAVAILABLE',
  INTERNAL: 'INTERNAL',
};

export function errorResponse(code, message, details = null) {
  return { code, message, details };
}

export function errorResult(code, message, details = null) {
  return { ok: false, error: errorResponse(code, message, details) };
}

/** Generic copy for an unexpected failure; the raw error stays in the log. */
export const INTERNAL_MESSAGE = 'Something went wrong — try again.';

function logInternalError(error, where) {
  const correlationId = crypto.randomBytes(8).toString('hex');
  console.error(`[JiraTack] ${where} failed (${correlationId}):`, error);
  return correlationId;
}

/**
 * An unexpected failure is reported to the client as generic copy plus the id
 * that keys the raw error in the server log (CONTRACTS Part 9, D98). Never put
 * `e.message`, a stack or Jira/KVS internals in a response.
 */
export function internalError(error, where = 'request') {
  const correlationId = logInternalError(error, where);
  return errorResult('INTERNAL', `${INTERNAL_MESSAGE} (ref ${correlationId})`, { correlationId });
}

/** Same contract for the web-trigger envelope, which takes a bare error object. */
export function internalErrorResponse(error, where = 'request') {
  const correlationId = logInternalError(error, where);
  return errorResponse('INTERNAL', `${INTERNAL_MESSAGE} (ref ${correlationId})`, { correlationId });
}
export const STATUS_BY_CODE = {
  BAD_REQUEST: 400,
  TOKEN_INVALID: 401,
  TOKEN_EXPIRED: 401,
  INSUFFICIENT_SCOPE: 403,
  LICENSE_INACTIVE: 403,
  NO_CANVAS_ACCESS: 403,
  CANVAS_NOT_EMPTY: 409,
  PAIRING_LIMIT: 409,
  CAPACITY_EXCEEDED: 409,
  NOT_FOUND: 404,
  PROJECT_DISABLED: 422,
  NO_CONTAINER: 409,
  CONTAINER_MISMATCH: 409,
  CONTAINER_MISSING: 409,
  VALIDATION_ERROR: 422,
  UPGRADE_REQUIRED: 403,
  RATE_LIMITED: 429,
  PAYLOAD_TOO_LARGE: 413,
  REGISTRY_UNAVAILABLE: 503,
  INTERNAL: 500,
};
