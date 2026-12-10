import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  ERROR_CODES,
  STATUS_BY_CODE,
  INTERNAL_MESSAGE,
  errorResult,
  errorResponse,
  internalError,
  internalErrorResponse,
} from './errors.js';
import {
  SECRET,
  ID_RE,
  captureConsoleError,
  assertInternalContract,
} from '../../scripts/test-support/internalErrorHelpers.mjs';

/**
 * M-1 (D98): `e.message` used to be returned to clients from unexpected
 * failures. The client now gets generic copy + a correlation id; the raw error
 * is only in the server log, keyed by the same id.
 */

test('M-1: internalError returns generic copy + correlation id and logs the raw error', () => {
  const raw = new Error(SECRET);
  const cap = captureConsoleError();
  let result;
  try {
    result = internalError(raw, 'unit');
  } finally {
    cap.restore();
  }

  const id = assertInternalContract(assert, result, { calls: cap.calls, where: 'unit', rawError: raw });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INTERNAL');
  assert.equal(result.error.message, `${INTERNAL_MESSAGE} (ref ${id})`);
  assert.deepEqual(result.error.details, { correlationId: id });
  assert.match(result.error.message, /\(ref [0-9a-f]{16}\)$/);
  // No stack, no name, no cause: no part of the Error is serialised to the client.
  assert.ok(!JSON.stringify(result).includes('Error'));
});

test('M-1: internalErrorResponse is the same contract for the web-trigger envelope', () => {
  const raw = new Error(SECRET);
  const cap = captureConsoleError();
  let result;
  try {
    result = internalErrorResponse(raw, 'webtrigger');
  } finally {
    cap.restore();
  }

  const id = assertInternalContract(assert, result, { calls: cap.calls, where: 'webtrigger', rawError: raw });
  // Bare errorResponse, not an errorResult: api.js wraps it in envelope().
  assert.equal(result.ok, undefined);
  assert.equal(result.code, 'INTERNAL');
  assert.equal(STATUS_BY_CODE[result.code], 500);
  assert.equal(result.message, `${INTERNAL_MESSAGE} (ref ${id})`);
  assert.deepEqual(result.details, { correlationId: id });
});

test('M-1: two internal failures get different correlation ids', () => {
  const first = new Error(SECRET);
  const second = new Error('ANOTHER_SECRET_DETAIL');
  const cap = captureConsoleError();
  let a;
  let b;
  try {
    a = internalError(first, 'unit');
    b = internalError(second, 'unit');
  } finally {
    cap.restore();
  }

  assert.match(a.error.details.correlationId, ID_RE);
  assert.match(b.error.details.correlationId, ID_RE);
  assert.notEqual(a.error.details.correlationId, b.error.details.correlationId);
  assert.equal(cap.calls.length, 2, 'one log line per failure');
  const markers = cap.calls.map((args) => args[0]);
  assert.ok(markers.includes(`[JiraTack] unit failed (${a.error.details.correlationId}):`));
  assert.ok(markers.includes(`[JiraTack] unit failed (${b.error.details.correlationId}):`));
  assert.equal(cap.calls[0][1], first);
  assert.equal(cap.calls[1][1], second);
});

test('M-1: the default where label is "request"', () => {
  const raw = new Error(SECRET);
  const cap = captureConsoleError();
  let result;
  try {
    result = internalError(raw);
  } finally {
    cap.restore();
  }
  assertInternalContract(assert, result, { calls: cap.calls, where: 'request', rawError: raw });
});

test('M-1: a thrown string is logged but never serialised to the client', () => {
  const cap = captureConsoleError();
  let result;
  try {
    result = internalError(SECRET, 'stringFailure');
  } finally {
    cap.restore();
  }
  assertInternalContract(assert, result, { calls: cap.calls, where: 'stringFailure', rawError: SECRET });
});

test('M-1: an undefined throw value still yields a well-formed correlation id', () => {
  const cap = captureConsoleError();
  let result;
  try {
    result = internalError(undefined, 'undefinedFailure');
  } finally {
    cap.restore();
  }
  assertInternalContract(assert, result, {
    calls: cap.calls,
    where: 'undefinedFailure',
    rawError: undefined,
    secret: null,
  });
  assert.match(result.error.details.correlationId, ID_RE);
});

test('M-1: deliberate errors for other codes keep their specific, actionable messages', () => {
  const result = errorResult('BAD_REQUEST', 'Only POST is supported.');
  assert.deepEqual(result, {
    ok: false,
    error: { code: 'BAD_REQUEST', message: 'Only POST is supported.', details: null },
  });
  assert.deepEqual(errorResponse('NOT_FOUND', 'Gone'), { code: 'NOT_FOUND', message: 'Gone', details: null });
  assert.equal(ERROR_CODES.INTERNAL, 'INTERNAL');
  assert.equal(STATUS_BY_CODE.INTERNAL, 500);
});
