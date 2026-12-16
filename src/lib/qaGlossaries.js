import crypto from 'node:crypto';
import { kvsDelete, kvsGet, kvsQueryAll, kvsSet } from './kvs.js';
import { mapLimit } from './concurrency.js';
import { normaliseWord, parseCsvRows } from './qaDictionary.js';
import { listPacks, packWords } from './qaPacks.js';
import { withLock } from './kvsLock.js';

/**
 * Custom glossaries: word lists an installation adds itself.
 *
 * The provided packs are curated by us; a glossary is the same object with the
 * customer as author — brand names, service lines, product vocabulary. Stored
 * installation-wide and enabled per canvas, exactly like a pack.
 */

export const GLOSSARY_LIMITS = {
  words: 5000,
  bytes: 1024 * 1024,
  glossaries: 20,
  chunkChars: 120000,
};

const INDEX_KEY = 'qaGloss:index';
const META_PREFIX = 'qaGloss:';
const CANVAS_PREFIX = 'qaCanvas:';

function metaKey(id) {
  return `${META_PREFIX}${id}:meta`;
}

function chunkKey(id, index) {
  return `${META_PREFIX}${id}:words:${index}`;
}

function slug(value) {
  return String(value || 'glossary')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'glossary';
}

async function readIndexStrict() {
  try {
    const stored = await kvsGet(INDEX_KEY);
    return Array.isArray(stored && stored.ids) ? stored.ids.filter((id) => typeof id === 'string') : [];
  } catch (e) {
    console.error('[JiraTack] glossary index read failed:', e && e.message ? e.message : e);
    return null;
  }
}

async function readIndex() {
  const ids = await readIndexStrict();
  return ids || [];
}

async function writeIndex(ids) {
  try {
    await kvsSet(INDEX_KEY, { version: 1, ids: [...new Set(ids)] });
    return true;
  } catch (e) {
    console.error('[JiraTack] glossary index write failed:', e && e.message ? e.message : e);
    return false;
  }
}

/**
 * A CSV with a `word` header, or a plain one-word-per-line list.
 *
 * Single words only, for the same reason the dictionary CSV is: the checker
 * works a token at a time, so a phrase would never match.
 */
export function parseGlossary(text) {
  const rows = parseCsvRows(text);
  const words = [];
  const rejected = [];
  const seen = new Set();
  let duplicates = 0;

  if (rows.length === 0) return { words, rejected, duplicates };

  const first = rows[0].map((cell) => String(cell || '').trim().toLowerCase());
  const wordAt = first.indexOf('word') >= 0 ? first.indexOf('word') : first.indexOf('term');
  const hasHeader = wordAt >= 0;
  const start = hasHeader ? 1 : 0;

  rows.slice(start).forEach((cells, index) => {
    const rowNumber = index + start + 1;
    const raw = String((hasHeader ? cells[wordAt] : cells[0]) || '').trim();
    if (!raw) return;

    if (raw.length > 40) {
      rejected.push({ row: rowNumber, reason: 'Longer than 40 characters', value: raw });
      return;
    }
    const word = normaliseWord(raw);
    if (!word) return;
    if (/\s/.test(word)) {
      rejected.push({ row: rowNumber, reason: 'Multi-word terms are not checked', value: raw });
      return;
    }
    if (seen.has(word)) {
      duplicates += 1;
      return;
    }
    if (words.length >= GLOSSARY_LIMITS.words) {
      rejected.push({
        row: rowNumber,
        reason: `The glossary is full (${GLOSSARY_LIMITS.words} words)`,
        value: raw,
      });
      return;
    }
    seen.add(word);
    words.push(word);
  });

  return { words, rejected, duplicates };
}

export async function listGlossaries() {
  const ids = await readIndex();
  const metas = await Promise.all(ids.map(async (id) => {
    try {
      const stored = await kvsGet(metaKey(id));
      return stored && typeof stored === 'object' ? stored : null;
    } catch (e) {
      return null;
    }
  }));
  return metas.filter(Boolean).sort((left, right) => String(left.name).localeCompare(String(right.name)));
}

export async function readGlossary(id) {
  if (!/^[a-z0-9-]{1,48}$/.test(String(id || ''))) return null;
  let meta;
  try {
    meta = await kvsGet(metaKey(id));
  } catch (e) {
    return null;
  }
  if (!meta || typeof meta !== 'object') return null;

  const parts = [];
  for (let index = 0; index < Number(meta.chunks || 0); index += 1) {
    try {
      const chunk = await kvsGet(chunkKey(id, index));
      if (typeof chunk !== 'string') return null;
      parts.push(chunk);
    } catch (e) {
      return null;
    }
  }
  return {
    id: meta.id,
    name: meta.name,
    version: meta.version,
    words: parts.join('\n').split('\n').filter(Boolean),
  };
}

export async function saveGlossary({ name, text, uploadedBy = null }) {
  const raw = String(text || '');
  if (!raw.trim()) return { error: 'A word list is required.' };
  if (Buffer.byteLength(raw, 'utf8') > GLOSSARY_LIMITS.bytes) {
    return { error: 'That file is larger than 1 MB.' };
  }

  const parsed = parseGlossary(raw);
  if (parsed.words.length === 0) {
    return { error: 'No usable words in that file.', rejected: parsed.rejected };
  }

  const id = `${slug(name)}-${crypto.createHash('sha256').update(raw).digest('hex').slice(0, 6)}`;

  const body = parsed.words.join('\n');
  const parts = [];
  for (let index = 0; index < body.length; index += GLOSSARY_LIMITS.chunkChars) {
    parts.push(body.slice(index, index + GLOSSARY_LIMITS.chunkChars));
  }

  // Cap, duplicate check, files and index entry are one read-modify-write of the
  // index document: two concurrent saves used to lose one id, and a failed read
  // was written back as the whole list (RA-6).
  const outcome = await withLock('qaGlossaryIndexLock', async () => {
    const ids = await readIndexStrict();
    if (!ids) return { error: 'The glossary list could not be read. Try again.', failed: true };
    if (ids.length >= GLOSSARY_LIMITS.glossaries) {
      return { error: `This installation already has ${GLOSSARY_LIMITS.glossaries} glossaries.` };
    }
    if (ids.includes(id)) {
      return { error: 'That glossary has already been added.' };
    }
    try {
      await mapLimit(parts, 6, (part, index) => kvsSet(chunkKey(id, index), part));
      await kvsSet(metaKey(id), {
        id,
        name: String(name || 'Glossary').slice(0, 60),
        version: 1,
        wordCount: parsed.words.length,
        chunks: parts.length,
        uploadedBy: uploadedBy || null,
        uploadedAt: new Date().toISOString(),
      });
    } catch (e) {
      return { error: 'The glossary could not be stored.', failed: true };
    }
    if (!(await writeIndex([...ids, id]))) {
      return { error: 'The glossary could not be indexed. Try again.', failed: true };
    }
    return { ok: true };
  });
  if (!outcome.locked) return { error: 'Another glossary change is in progress. Try again.', busy: true };
  if (!outcome.value || outcome.value.error) return outcome.value || { error: 'The glossary could not be stored.', failed: true };

  return {
    glossary: {
      id,
      name: String(name || 'Glossary').slice(0, 60),
      version: 1,
      wordCount: parsed.words.length,
      custom: true,
    },
    rejected: parsed.rejected,
    duplicates: parsed.duplicates,
  };
}

/**
 * Strict usage check for the delete path: a failed query must not read as
 * "unused" and let an in-use glossary be deleted (W3 review follow-up).
 */
async function glossaryUsageStrict(id) {
  let entries;
  try {
    entries = await kvsQueryAll(CANVAS_PREFIX, { max: 500 });
  } catch (e) {
    console.error('[JiraTack] Glossary usage check failed:', e && e.message ? e.message : e);
    return { ok: false, usage: 0 };
  }
  return {
    ok: true,
    usage: entries.filter((entry) => {
      const value = entry && entry.value;
      return value && Array.isArray(value.packs) && value.packs.includes(id);
    }).length,
  };
}

/**
 * Meta read that distinguishes "no such glossary" from "could not read it":
 * a store blip must not be mistaken for deleted data and unindex a live
 * glossary (deleteGlossary review follow-up).
 */
async function readGlossaryMetaStrict(id) {
  if (!/^[a-z0-9-]{1,48}$/.test(String(id || ''))) return { ok: true, meta: null };
  try {
    const meta = await kvsGet(metaKey(id));
    return { ok: true, meta: meta && typeof meta === 'object' ? meta : null };
  } catch (e) {
    console.error('[JiraTack] Glossary meta read failed:', e && e.message ? e.message : e);
    return { ok: false, meta: null };
  }
}

export async function deleteGlossary(id) {
  if (typeof id !== 'string' || !id) return { error: 'That glossary does not exist.' };

  // The index lock is taken FIRST. The index row is rewritten before any data
  // is deleted, so a failure always leaves either nothing changed or orphan
  // data that can be re-uploaded / retried — never an index id with no data
  // that blocks the slot (W3 review follow-up). A read failure is not mistaken
  // for a missing glossary.
  const outcome = await withLock('qaGlossaryIndexLock', async () => {
    const ids = await readIndexStrict();
    if (!ids) return { error: 'The glossary list could not be read. Try again.', failed: true };
    const metaRead = await readGlossaryMetaStrict(id);
    if (!metaRead.ok) return { error: 'The glossary could not be read. Try again.', failed: true };
    if (!metaRead.meta) {
      // Data gone but the id lingering in the index: drop the id so the slot is
      // not lost forever.
      if (ids.includes(id) && !(await writeIndex(ids.filter((entry) => entry !== id)))) {
        return { error: 'The glossary could not be removed from the list. Try again.', failed: true };
      }
      return { error: 'That glossary does not exist.' };
    }
    const usage = await glossaryUsageStrict(id);
    if (!usage.ok) return { error: 'The glossary usage could not be checked. Try again.', failed: true };
    if (usage.usage > 0) {
      return {
        error: `${usage.usage} canvas${usage.usage === 1 ? '' : 'es'} use this glossary. Turn it off there first.`,
      };
    }
    if (!(await writeIndex(ids.filter((entry) => entry !== id)))) {
      return { error: 'The glossary could not be removed from the list. Try again.', failed: true };
    }
    try {
      const chunks = Number(metaRead.meta.chunks || 0);
      for (let index = 0; index < chunks; index += 1) {
        await kvsDelete(chunkKey(id, index));
      }
      await kvsDelete(metaKey(id));
    } catch (e) {
      return { error: 'The glossary could not be deleted.', failed: true };
    }
    return { deleted: id };
  });
  if (!outcome.locked) {
    return { error: 'Another glossary change is in progress. Try again.', busy: true };
  }
  return outcome.value || { error: 'The glossary could not be deleted.', failed: true };
}

/** Provided packs plus custom glossaries, in one list. */
export async function listAllPacks() {
  const provided = listPacks();
  const custom = (await listGlossaries()).map((glossary) => ({
    id: glossary.id,
    name: glossary.name,
    sector: 'Custom',
    description: 'Uploaded glossary',
    language: 'en',
    version: glossary.version,
    licence: '',
    sample: false,
    custom: true,
    wordCount: glossary.wordCount,
  }));
  return [...provided, ...custom];
}

/** One pack's words, whether provided or uploaded. */
export async function readAnyPackWords(id) {
  const provided = packWords(id);
  if (provided) return provided;
  const glossary = await readGlossary(id);
  if (!glossary) return null;
  return {
    id: glossary.id,
    name: glossary.name,
    version: glossary.version,
    words: glossary.words,
  };
}

/** Keep only ids that still exist, so a deleted glossary stops suppressing. */
export async function resolveAnyPackIds(ids) {
  const all = await listAllPacks();
  const known = new Set(all.map((pack) => pack.id));
  return (Array.isArray(ids) ? ids : []).filter((id) => known.has(id));
}
