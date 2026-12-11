import { errorResult } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import { cleanIgnoreTerms, updateCanvasRecordResult } from '../../lib/canvasRegistry.js';

/**
 * QA ignore list (Q17).
 *
 * Shared config on the canvas record, unlike a reviewer's decisions: "JiraTack"
 * is a brand name whether Alex or Sam is reading, so suppressing it should not
 * have to be repeated per person. Writing is still gated on the pack and on
 * canvas access, and the client confirms before adding, because it affects
 * everyone.
 */

const MAX_TERM = 80;
const MAX_TERMS = 300;
const TOOL_SCOPE = /^[a-z0-9][a-z0-9-]{0,31}$/;

function validate(payload, claims) {
  if (!claims || typeof claims.sub !== 'string' || claims.sub.length === 0) {
    return { error: errorResult('TOKEN_INVALID', 'A reviewer identity is required.') };
  }
  if (claims.scope === 'guest_create') {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'Guests do not have QA tools.') };
  }
  if (claims.qaAvailable !== true) {
    return { error: errorResult('UPGRADE_REQUIRED', 'The QA pack is not enabled for this installation.') };
  }
  const canvasId = typeof (payload && payload.canvasId) === 'string' ? payload.canvasId.trim() : '';
  if (!canvasId) return { error: errorResult('BAD_REQUEST', 'canvasId is required.') };
  if (!canAccessCanvas(claims, canvasId)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.') };
  }
  return { accountId: claims.sub, canvasId };
}

function readTerms(record) {
  return Array.isArray(record && record.qaIgnore)
    ? record.qaIgnore.filter((entry) => entry && typeof entry.term === 'string')
    : [];
}

export async function qaGetIgnore(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');

  return { ok: true, data: { terms: readTerms(canvas) } };
}

export async function qaSetIgnore(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  const rawTerm = typeof (payload && payload.term) === 'string' ? payload.term.trim() : '';
  const term = rawTerm.slice(0, MAX_TERM);
  if (!term) return errorResult('BAD_REQUEST', 'term is required.');
  if (payload.tool !== undefined && !TOOL_SCOPE.test(String(payload.tool))) {
    return errorResult('BAD_REQUEST', 'tool must be a QA tool id when given.');
  }
  const action = payload && payload.action === 'remove' ? 'remove' : 'add';

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');

  // The list is read and written inside the record's lock: two reviewers adding
  // a term at once used to read the same list and lose one (D106).
  let decision = null;
  const outcome = await updateCanvasRecordResult(canvas.key, (record) => {
    const existing = readTerms(record);
    const key = term.toLowerCase();
    const without = existing.filter((entry) => entry.term.toLowerCase() !== key);

    if (action === 'remove') {
      if (without.length === existing.length) {
        decision = { changed: false, terms: existing };
        return null;
      }
      decision = { changed: true, terms: without };
      return { ...record, qaIgnore: cleanIgnoreTerms(without) };
    }

    // Already present: keep the original entry (and its casing/provenance).
    if (without.length !== existing.length) {
      decision = { changed: false, terms: existing };
      return null;
    }

    if (without.length >= MAX_TERMS) {
      decision = { changed: false, full: true };
      return null;
    }

    const next = without.concat([{ term, by: request.accountId, at: new Date().toISOString() }]);
    decision = { changed: true, terms: next };
    return { ...record, qaIgnore: cleanIgnoreTerms(next) };
  });

  if (outcome.status === 'busy') {
    return errorResult('RATE_LIMITED', 'Another change to this canvas is in progress. Try again.');
  }
  if (decision && decision.full) {
    return errorResult('CAPACITY_EXCEEDED', 'The ignore list for this canvas is full.');
  }
  if (decision && !decision.changed) {
    return { ok: true, data: { terms: decision.terms, changed: false } };
  }
  if (outcome.status !== 'written' || !outcome.record) {
    return errorResult('INTERNAL', 'The canvas could not be updated.');
  }

  return { ok: true, data: { terms: readTerms(outcome.record), changed: true } };
}
