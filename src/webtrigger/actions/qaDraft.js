import { errorResult } from '../../lib/errors.js';
import { canvasIdsFromPayload, resolveCanvas } from '../../lib/canvasIdentity.js';
import {
  deleteDraft,
  readDraft,
  writeDraft,
} from '../../lib/qaWizard.js';
import {
  sanitizeDescriptionText,
  sanitizeIsoOrNull,
  sanitizeSkippedWords,
  sanitizeStagedList,
  sanitizeTicketDefinition,
  validateCommon,
} from './qaWizardPayload.js';

/**
 * Save, read or clear the reviewer's wizard draft for one canvas+page+tool
 * (D125). The draft holds the ticket definition, staged findings, reviewed
 * description and whether a scan has run — everything needed to resume after
 * the panel is closed or the page reloaded. Submitting the ticket clears it.
 */

const MAX_DRAFT_BYTES = 180 * 1024;

export async function qaDraft(payload, claims) {
  const request = validateCommon(payload, claims);
  if (request.error) return request.error;

  const canvas = await resolveCanvas(canvasIdsFromPayload({ canvasId: request.canvasId }));
  if (!canvas) return errorResult('NOT_FOUND', 'That canvas does not exist.');

  const op = payload && payload.op === 'get' ? 'get' : (payload && payload.op === 'clear' ? 'clear' : 'save');
  const canvasKey = canvas.key;

  if (op === 'get') {
    const draft = await readDraft(request.accountId, canvasKey, request.pageUrl, request.tool);
    return { ok: true, data: { draft } };
  }

  if (op === 'clear') {
    const cleared = await deleteDraft(request.accountId, canvasKey, request.pageUrl, request.tool);
    return { ok: true, data: { cleared } };
  }

  const incoming = (payload && payload.draft) || {};
  const ticket = incoming.ticket == null ? null : sanitizeTicketDefinition(incoming.ticket);
  if (incoming.ticket != null && !ticket) {
    return errorResult('VALIDATION_ERROR', 'The ticket definition is invalid or too large.');
  }
  const staged = sanitizeStagedList(incoming.staged);
  const record = {
    ticket,
    staged,
    skippedWords: sanitizeSkippedWords(incoming.skippedWords),
    descriptionText: sanitizeDescriptionText(incoming.descriptionText),
    descriptionEdited: incoming.descriptionEdited === true,
    scanAt: sanitizeIsoOrNull(incoming.scanAt),
    cycleAt: sanitizeIsoOrNull(incoming.cycleAt),
  };

  const bytes = Buffer.byteLength(JSON.stringify(record), 'utf8');
  if (bytes > MAX_DRAFT_BYTES) {
    return errorResult(
      'CAPACITY_EXCEEDED',
      'This draft is too large to store. Remove some staged findings and try again.',
      { bytes, limit: MAX_DRAFT_BYTES },
    );
  }

  const stored = await writeDraft(request.accountId, canvasKey, request.pageUrl, request.tool, record);
  if (!stored) return errorResult('INTERNAL', 'The draft could not be saved.');

  return {
    ok: true,
    data: {
      saved: true,
      updatedAt: stored.updatedAt,
      draft: stored,
    },
  };
}
