import { kvsGet, kvsSet } from './kvs.js';
import { withLock } from './kvsLock.js';

/**
 * "Custom Terms": words this site treats as correct, whoever is reviewing.
 *
 * Installation-scoped, because these are facts about the client's language —
 * brand names, products, proper nouns — not about one reviewer or one page.
 * The value of a term is that it is learned once; a per-canvas copy would mean
 * re-teaching every round.
 *
 * Entries carry who added them, when, an optional definition and where they
 * came from. A shared switch that hides defects has to be attributable.
 */

const KEY = 'qaDictionary:words';
const MAX_WORDS = 500;
const MAX_WORD = 40;
const MAX_DEFINITION = 280;

/** Whole-word, case-insensitive, punctuation-trimmed. */
export function normaliseWord(value) {
  const raw = typeof value === 'string' ? value : value == null ? '' : String(value);
  const word = raw
    .replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
  return word.length > MAX_WORD ? word.slice(0, MAX_WORD) : word;
}

function cleanDefinition(value) {
  const text = String(value == null ? '' : value).replace(/\s+/g, ' ').trim();
  return text.length > MAX_DEFINITION ? `${text.slice(0, MAX_DEFINITION - 1)}\u2026` : text;
}

function entryOf(value) {
  if (!value || typeof value !== 'object') return null;
  const word = normaliseWord(value.word);
  if (!word) return null;
  return {
    word,
    definition: cleanDefinition(value.definition),
    addedBy: typeof value.addedBy === 'string' && value.addedBy ? value.addedBy : null,
    addedAt: typeof value.addedAt === 'string' && value.addedAt ? value.addedAt : null,
    source: typeof value.source === 'string' && value.source ? value.source : 'manual',
  };
}

/** Raw record: words plus the revision validator for the client cache. */
export async function readDictionaryRecord() {
  try {
    return (await kvsGet(KEY)) || null;
  } catch (e) {
    console.error('[JiraTack] QA dictionary read failed:', e && e.message ? e.message : e);
    return null;
  }
}

function shapeEntries(stored) {
  const raw = Array.isArray(stored && stored.words) ? stored.words : [];
  const seen = new Set();
  const entries = [];
  raw.forEach((value) => {
    const entry = entryOf(value);
    if (!entry || seen.has(entry.word)) return;
    seen.add(entry.word);
    if (entries.length < MAX_WORDS) entries.push(entry);
  });
  return entries;
}

/**
 * Strict read for the locked write paths: `null` means the record could not be
 * read, which must not be written back as an empty dictionary (C1).
 */
async function readDictionaryStrict() {
  try {
    return shapeEntries((await kvsGet(KEY)) || null);
  } catch (e) {
    console.error('[JiraTack] QA dictionary read failed:', e && e.message ? e.message : e);
    return null;
  }
}

export async function readDictionary() {
  const entries = await readDictionaryStrict();
  return entries || [];
}

async function writeDictionary(entries) {
  const unique = [];
  const seen = new Set();
  (Array.isArray(entries) ? entries : []).forEach((value) => {
    const entry = entryOf(value);
    if (!entry || seen.has(entry.word) || unique.length >= MAX_WORDS) return;
    seen.add(entry.word);
    unique.push(entry);
  });
  // Monotonic revision: the client cache keys on it, so every content change
  // must move it. A hardcoded constant here once served every browser a
  // stale dictionary with no way to tell.
  let revision = 0;
  try {
    const prior = await kvsGet(KEY);
    revision = Number((prior && prior.version) || 0) || 0;
  } catch (e) {
    // A failed read still writes; the revision just restarts.
  }
  try {
    await kvsSet(KEY, { version: revision + 1, words: unique, updatedAt: new Date().toISOString() });
    return unique;
  } catch (e) {
    console.error('[JiraTack] QA dictionary write failed:', e && e.message ? e.message : e);
    return null;
  }
}

export async function addDictionaryWord(word, { by = null, definition = '', source = 'manual' } = {}) {
  const normalised = normaliseWord(word);
  if (!normalised) return readDictionary();
  // Read-modify-write: two reviewers adding at once used to lose one word.
  const outcome = await withLock(`qaDictionary:${KEY}`, () => addDictionaryWordLocked(normalised, {
    by, definition, source,
  }));
  // `null` says another write holds the dictionary; the action answers
  // RATE_LIMITED rather than claiming a word it did not store.
  return outcome.locked ? outcome.value : null;
}

async function addDictionaryWordLocked(normalised, { by, definition, source }) {
  const entries = await readDictionaryStrict();
  if (!entries) return { readFailed: true };
  const existing = entries.find((entry) => entry.word === normalised);
  if (existing) {
    const nextDefinition = cleanDefinition(definition) || existing.definition;
    if (nextDefinition === existing.definition) return entries;
    const next = entries.map((entry) => (
      entry.word === normalised ? { ...entry, definition: nextDefinition } : entry
    ));
    const written = await writeDictionary(next);
    // A failed write is not "unchanged": the action must report it, not return
    // the old list as a success (RA-5).
    return written === null ? { writeFailed: true } : written;
  }
  const next = entries.concat([{
    word: normalised,
    definition: cleanDefinition(definition),
    addedBy: typeof by === 'string' && by ? by : null,
    addedAt: new Date().toISOString(),
    source,
  }]);
  const written = await writeDictionary(next);
  return written === null ? { writeFailed: true } : written;
}

export async function removeDictionaryWord(word) {
  const normalised = normaliseWord(word);
  const outcome = await withLock(`qaDictionary:${KEY}`, () => removeDictionaryWordLocked(normalised));
  return outcome.locked ? outcome.value : null;
}

async function removeDictionaryWordLocked(normalised) {
  const entries = await readDictionaryStrict();
  if (!entries) return { readFailed: true };
  const next = entries.filter((entry) => entry.word !== normalised);
  if (next.length === entries.length) return entries;
  const written = await writeDictionary(next);
  return written === null ? { writeFailed: true } : written;
}

/**
 * Minimal RFC-4180 reader: quoted fields, doubled quotes, commas and newlines
 * inside quotes, CRLF or LF, optional BOM. A CSV a client exports from
 * anything should survive this.
 */
export function parseCsvRows(text) {
  const source = String(text == null ? '' : text).replace(/^\uFEFF/, '');
  const rows = [];
  let row = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index];
    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }
    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (char !== '\r') {
      field += char;
    }
  }
  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  return rows;
}

/**
 * `word,definition` (header required). Single words only: the checker works a
 * token at a time, so a phrase would never match, and silently splitting it
 * would hide that from the person who uploaded it.
 */
export async function importDictionaryCsv(text, { by = null, dryRun = false } = {}) {
  // A dry run never writes, so it does not need the lock.
  if (dryRun) return importDictionaryCsvLocked(text, { by, dryRun });
  const outcome = await withLock(`qaDictionary:${KEY}`, () => importDictionaryCsvLocked(text, {
    by, dryRun,
  }));
  return outcome.locked ? outcome.value : null;
}

async function importDictionaryCsvLocked(text, { by = null, dryRun = false } = {}) {
  const rows = parseCsvRows(text);
  const current = await readDictionaryStrict();
  if (!current) return { readFailed: true };
  const empty = { added: 0, duplicates: 0, rejected: [], entries: current };
  if (rows.length === 0) return empty;

  const header = rows[0].map((cell) => String(cell || '').trim().toLowerCase());
  const wordAt = header.indexOf('word') >= 0 ? header.indexOf('word') : header.indexOf('term');
  const definitionAt = header.indexOf('definition');
  if (wordAt < 0) {
    return { ...empty, error: 'The first row must be a header with a "word" column.' };
  }

  const entries = current;
  const byWord = new Map(entries.map((entry) => [entry.word, entry]));
  const rejected = [];
  let added = 0;
  let duplicates = 0;
  const now = new Date().toISOString();

  for (let index = 1; index < rows.length; index += 1) {
    const rowNumber = index + 1;
    const cells = rows[index] || [];
    const rawWord = String(cells[wordAt] || '').trim();
    const definition = cleanDefinition(cells[definitionAt]);
    if (!rawWord && !definition) continue;

    if (!rawWord) {
      rejected.push({ row: rowNumber, reason: 'No word in this row', value: '' });
      continue;
    }
    if (rawWord.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, '').length > MAX_WORD) {
      rejected.push({ row: rowNumber, reason: `Longer than ${MAX_WORD} characters`, value: rawWord });
      continue;
    }
    const word = normaliseWord(rawWord);
    if (!word) {
      rejected.push({ row: rowNumber, reason: 'No letters or digits', value: rawWord });
      continue;
    }
    if (/\s/.test(word)) {
      rejected.push({ row: rowNumber, reason: 'Multi-word terms are not checked', value: rawWord });
      continue;
    }

    const existing = byWord.get(word);
    if (existing) {
      duplicates += 1;
      // Last row wins for the definition, but not for who added the word.
      if (definition) byWord.set(word, { ...existing, definition });
      continue;
    }
    if (byWord.size >= MAX_WORDS) {
      rejected.push({ row: rowNumber, reason: `The list is full (${MAX_WORDS} words)`, value: word });
      continue;
    }

    byWord.set(word, {
      word,
      definition,
      addedBy: by || null,
      addedAt: now,
      source: 'csv',
    });
    added += 1;
  }

  const next = [...byWord.values()];
  // A preview is the same parse and the same rejections, without the write.
  const written = dryRun ? next : await writeDictionary(next);
  return {
    added,
    duplicates,
    rejected,
    entries: written === null ? entries : written,
    ...(written === null ? { writeFailed: true } : {}),
  };
}
