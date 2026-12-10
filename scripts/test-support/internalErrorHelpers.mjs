/**
 * Shared assertions for the M-1 contract: an unexpected failure returns generic
 * copy plus a correlation id, while the raw error is only ever in the log.
 */

export const SECRET = 'SECRET_INTERNAL_DETAIL';
export const INTERNAL_MESSAGE = 'Something went wrong — try again.';
export const ID_RE = /^[0-9a-f]{16}$/;

function asText(value) {
  if (typeof value === 'string') return value;
  if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
  if (value === undefined) return 'undefined';
  try { return JSON.stringify(value); } catch (e) { return String(value); }
}

export function logText(calls) {
  return calls.map((args) => args.map(asText).join(' ')).join('\n');
}

/** Temporarily replace console.error; always restore in a finally block. */
export function captureConsoleError() {
  const original = console.error;
  const calls = [];
  console.error = (...args) => { calls.push(args); };
  return { calls, restore: () => { console.error = original; } };
}

/** Accepts an errorResult ({ok:false,error}) or a bare errorResponse. */
export function errorOf(result) {
  return result && result.error ? result.error : result;
}

/**
 * Assert the D98 contract on a result and its captured console.error calls.
 * Returns the correlation id so a test can cross-check the log/response pair.
 */
export function assertInternalContract(assert, result, { calls, where, rawError, secret = SECRET } = {}) {
  if (result && result.error) assert.equal(result.ok, false, 'errorResult shape must carry ok:false');
  const err = errorOf(result);
  assert.equal(err.code, 'INTERNAL', 'an unexpected failure is reported as INTERNAL');
  assert.ok(err.details, 'details must carry the correlation id');
  const id = err.details.correlationId;
  assert.match(id, ID_RE, 'correlation id is 16 lowercase hex characters');
  assert.equal(err.message, `${INTERNAL_MESSAGE} (ref ${id})`, 'generic copy plus the log ref');
  assert.ok(!JSON.stringify(result).includes(SECRET), 'the raw detail must never reach the client');
  if (secret !== null) {
    assert.ok(!JSON.stringify(result).includes(secret), `raw detail ${secret} must never reach the client`);
  }

  const marker = `[JiraTack] ${where} failed (${id}):`;
  const call = calls.find((args) => args[0] === marker);
  assert.ok(call, `expected a console.error line starting with ${marker}; got: ${logText(calls)}`);
  assert.ok(call.length > 1, 'the raw error must be logged as an argument, not stringified into the client copy');
  if (rawError !== undefined) {
    assert.ok(call.slice(1).includes(rawError), 'the raw error value must appear in the log');
  }
  if (secret !== null) {
    assert.ok(logText([call]).includes(secret), `the raw detail ${secret} must appear in the log`);
  }
  return id;
}
