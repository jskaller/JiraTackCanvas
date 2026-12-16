import { errorResult, internalError } from '../../lib/errors.js';
import { canAccessCanvas } from '../middleware/scope.js';
import { claimsAreAdmin } from '../../lib/access.js';
import {
  addDictionaryWord,
  importDictionaryCsv,
  readDictionary,
  readDictionaryRecord,
  removeDictionaryWord,
} from '../../lib/qaDictionary.js';
import { readCanvasQaConfig, writeCanvasQaConfig } from '../../lib/qaCanvasConfig.js';

/**
 * "Custom Terms": the words this site treats as correct.
 *
 * Reading is part of every spelling scan, so it carries the same gates as the
 * rest of the pack. Writing is a shared decision — it changes what every
 * reviewer sees — which is why entries carry their author.
 *
 * The list is installation-wide; a canvas carries only the switch that decides
 * whether it applies there.
 */

const OPS = new Set(['get', 'add', 'remove', 'import', 'setEnabled']);
const MAX_CSV_BYTES = 1024 * 1024;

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

  const op = payload && OPS.has(payload.op) ? payload.op : 'get';
  const canvasId = typeof (payload && payload.canvasId) === 'string' ? payload.canvasId.trim() : '';
  if (canvasId && !canAccessCanvas(claims, canvasId)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'This canvas is not available to you.') };
  }

  const word = payload && typeof payload.word === 'string' ? payload.word.trim() : '';
  const definition = payload && typeof payload.definition === 'string'
    ? payload.definition.slice(0, 600)
    : '';
  const csv = payload && typeof payload.csv === 'string' ? payload.csv : '';

  if (op === 'setEnabled' && !canvasId) {
    return { error: errorResult('BAD_REQUEST', 'canvasId is required to change this for a canvas.') };
  }
  // Adding a word is a reviewing act any seat holder can take (it is the same
  // write as "Add to Custom Terms" on a finding). Removing or bulk-importing
  // the shared list is an admin act: it changes what everyone sees, and it is
  // the way a hidden flag is brought back (D88).
  if ((op === 'remove' || op === 'import') && !claimsAreAdmin(claims)) {
    return { error: errorResult('INSUFFICIENT_SCOPE', 'Only Jira admins can change the shared list.') };
  }
  if ((op === 'add' || op === 'remove') && !word) {
    return { error: errorResult('BAD_REQUEST', 'A word is required.') };
  }
  if (op === 'import') {
    if (!csv.trim()) return { error: errorResult('BAD_REQUEST', 'A CSV file is required.') };
    if (csv.length > MAX_CSV_BYTES) {
      return { error: errorResult('BAD_REQUEST', 'That file is larger than 1 MB.') };
    }
  }

  return {
    op,
    canvasId,
    word: word.slice(0, 80),
    definition,
    csv,
    dryRun: Boolean(payload && payload.dryRun),
    enabled: payload && payload.enabled !== false,
  };
}

export async function qaDictionary(payload, claims) {
  const request = validate(payload, claims);
  if (request.error) return request.error;

  if (request.op === 'setEnabled') {
    const config = await writeCanvasQaConfig(
      request.canvasId,
      { customTerms: request.enabled },
      { by: claims.sub },
    );
    if (!config.ok) return errorResult(config.busy ? 'RATE_LIMITED' : 'INTERNAL', config.error);
    return { ok: true, data: { enabled: config.config.customTerms } };
  }

  if (request.op === 'add') {
    const words = await addDictionaryWord(request.word, {
      by: claims.sub,
      definition: request.definition,
      source: 'manual',
    });
    if (!words) return errorResult('RATE_LIMITED', 'Another dictionary change is in progress. Try again.');
    if (!Array.isArray(words)) return internalError(new Error('Dictionary write failed'), 'qaDictionary');
    return { ok: true, data: { words, added: request.word } };
  }

  if (request.op === 'remove') {
    const words = await removeDictionaryWord(request.word);
    if (!words) return errorResult('RATE_LIMITED', 'Another dictionary change is in progress. Try again.');
    if (!Array.isArray(words)) return internalError(new Error('Dictionary write failed'), 'qaDictionary');
    return { ok: true, data: { words, removed: request.word } };
  }

  if (request.op === 'import') {
    const report = await importDictionaryCsv(request.csv, {
      by: claims.sub,
      dryRun: request.dryRun,
    });
    if (!report) return errorResult('RATE_LIMITED', 'Another dictionary change is in progress. Try again.');
    if (report.error) return errorResult('BAD_REQUEST', report.error);
    if (report.writeFailed || report.readFailed) return internalError(new Error('Dictionary change failed'), 'qaDictionary');
    return {
      ok: true,
      data: {
        words: report.entries,
        added: report.added,
        duplicates: report.duplicates,
        rejected: report.rejected,
        preview: request.dryRun,
      },
    };
  }

  const [words, config, record] = await Promise.all([
    readDictionary(),
    request.canvasId ? readCanvasQaConfig(request.canvasId) : Promise.resolve(null),
    readDictionaryRecord(),
  ]);
  return {
    ok: true,
    data: {
      words,
      // No canvas means "the installation default", which is on.
      enabled: config ? config.customTerms : true,
      // Revision validator for the client cache: the dictionary revision plus
      // the canvas switch revision. Either write must invalidate the entry.
      version: `${(record && record.version) || 0}:${(config && config.updatedAt) || ''}`,
    },
  };
}
