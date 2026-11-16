import crypto from 'node:crypto';
import { kvsDelete, kvsGet, kvsQueryAll, kvsSet } from './kvs.js';
import { mapLimit } from './concurrency.js';

/**
 * Customer-supplied language packs (Hunspell `.aff` + `.dic`).
 *
 * Installation-wide, like Custom Terms: a French pack uploaded once is offered
 * to every canvas. Kept in chunks because a dictionary is far larger than one
 * KVS value, and a manifest so a partial write is detectable.
 *
 * Hard limits are deliberate: a dictionary over these is either not a
 * dictionary or not meant for checking a page, and the parse cost lands in a
 * reviewer's browser.
 */

export const LIMITS = {
  affBytes: 2 * 1024 * 1024,
  dicBytes: 6 * 1024 * 1024,
  totalBytes: 6 * 1024 * 1024,
  packs: 20,
  chunkChars: 120000,
};

const INDEX_KEY = 'qaLang:index';
const META_PREFIX = 'qaLang:';
const CANVAS_PREFIX = 'qaCanvas:';

function metaKey(id) {
  return `${META_PREFIX}${id}:meta`;
}

function chunkKey(id, kind, index) {
  return `${META_PREFIX}${id}:${kind}:${index}`;
}

function slug(value) {
  return String(value || 'language')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'language';
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

async function readIndex() {
  try {
    const stored = await kvsGet(INDEX_KEY);
    return Array.isArray(stored && stored.ids) ? stored.ids.filter((id) => typeof id === 'string') : [];
  } catch (e) {
    console.error('[JiraTack] language pack index read failed:', e && e.message ? e.message : e);
    return [];
  }
}

async function writeIndex(ids) {
  try {
    await kvsSet(INDEX_KEY, { version: 1, ids: [...new Set(ids)] });
    return true;
  } catch (e) {
    console.error('[JiraTack] language pack index write failed:', e && e.message ? e.message : e);
    return false;
  }
}

/** Metadata only — what the selectors need. */
export async function listLanguagePacks() {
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

export async function readLanguagePack(id) {
  if (!/^[a-z0-9-]{1,40}$/.test(String(id || ''))) return null;
  let meta;
  try {
    meta = await kvsGet(metaKey(id));
  } catch (e) {
    return null;
  }
  if (!meta || typeof meta !== 'object') return null;

  const parts = { aff: [], dic: [] };
  for (const kind of ['aff', 'dic']) {
    const count = Number((meta.chunks && meta.chunks[kind]) || 0);
    try {
      parts[kind] = await mapLimit(
        Array.from({ length: count }, (_, index) => index),
        6,
        (index) => kvsGet(chunkKey(id, kind, index)),
      );
    } catch (e) {
      return null;
    }
    if (parts[kind].length !== count || parts[kind].some((chunk) => typeof chunk !== 'string')) {
      return null;
    }
  }
  return {
    id: meta.id,
    name: meta.name,
    version: meta.version,
    licence: meta.licence,
    aff: parts.aff.join(''),
    dic: parts.dic.join(''),
  };
}

/**
 * Store a validated pair. `validate` is passed in by the caller so the storage
 * module stays free of the parser (and the parser out of the webtrigger bundle).
 */
/**
 * Chunked upload: begin, append pieces, finish.
 *
 * A single call carrying a 2.5 MB pair both transfers megabytes and writes 25
 * KVS values, which is what took the resolver past its 25 s limit. Each call
 * here is small, so the total can take as long as it needs without any one
 * invocation timing out.
 */
export async function beginLanguageUpload({ name, code, licence = '', uploadedBy = null }) {
  const cleanName = String(name || '').trim();
  if (!cleanName) return { error: 'A language name is required.' };

  // The id is the language code, so a page with lang="fr" finds this pack with
  // no configuration at all. One pack per code; replace by removing first.
  const cleanCode = String(code || '').trim().toLowerCase();
  if (!/^[a-z]{2,3}$/.test(cleanCode)) {
    return { error: 'A two- or three-letter language code is required (e.g. fr).' };
  }

  const existing = await listLanguagePacks();
  if (existing.length >= LIMITS.packs) {
    return { error: `This installation already has ${LIMITS.packs} language packs.` };
  }
  if (existing.some((pack) => pack.id === cleanCode || pack.code === cleanCode)) {
    return { error: `A dictionary for "${cleanCode}" is already installed. Remove it first.` };
  }
  // An upload that never finished is still occupying the code.
  try {
    if (await kvsGet(metaKey(cleanCode))) {
      return { error: `A dictionary for "${cleanCode}" is already installed. Remove it first.` };
    }
  } catch (e) {
    // Fall through; the write below will surface a real storage problem.
  }
  const uploaded = await kvsQueryAll(META_PREFIX, { max: 200 });
  const pending = uploaded.filter((entry) => entry && entry.value && entry.value.status === 'uploading');
  if (pending.length >= 3) {
    return { error: 'Another language upload is still in progress.' };
  }

  const id = cleanCode;
  try {
    await kvsSet(metaKey(id), {
      id,
      code: cleanCode,
      name: cleanName.slice(0, 60),
      licence: String(licence || '').slice(0, 200),
      status: 'uploading',
      chunks: { aff: 0, dic: 0 },
      uploadedBy: uploadedBy || null,
      uploadedAt: new Date().toISOString(),
    });
  } catch (e) {
    return { error: 'The upload could not be started.' };
  }
  return { id };
}

export async function appendLanguageChunk({ id, kind, index, text }) {
  if (!/^[a-z0-9-]{1,48}$/.test(String(id || ''))) return { error: 'Unknown upload.' };
  if (kind !== 'aff' && kind !== 'dic') return { error: 'Unknown file.' };
  if (typeof text !== 'string' || text.length === 0) return { error: 'Empty chunk.' };
  if (text.length > 200000) return { error: 'Chunk too large.' };
  const at = Number(index);
  if (!Number.isInteger(at) || at < 0 || at > 200) return { error: 'Bad chunk index.' };

  let meta;
  try {
    meta = await kvsGet(metaKey(id));
  } catch (e) {
    return { error: 'The upload could not be read.' };
  }
  if (!meta || meta.status !== 'uploading') return { error: 'No upload is in progress.' };

  try {
    await kvsSet(chunkKey(id, kind, at), text);
  } catch (e) {
    return { error: 'That piece could not be stored.' };
  }
  const counts = { ...(meta.chunks || { aff: 0, dic: 0 }) };
  counts[kind] = Math.max(Number(counts[kind]) || 0, at + 1);
  const bytes = (Number(meta.bytes) || 0) + Buffer.byteLength(text, 'utf8');
  await kvsSet(metaKey(id), { ...meta, chunks: counts, bytes });
  return { received: counts[kind], kind };
}

/**
 * Finish an upload without reassembling it.
 *
 * Reading every chunk and parsing a 2.5 MB dictionary inside the resolver is
 * what timed out. The browser has already parsed the pair (the same nspell
 * build the checker uses); the server only needs the first chunk of each file
 * for structural checks and the byte totals it accumulated along the way.
 */
export async function finishLanguageUpload(id) {
  if (!/^[a-z0-9-]{1,48}$/.test(String(id || ''))) return { error: 'Unknown upload.' };
  let meta;
  try {
    meta = await kvsGet(metaKey(id));
  } catch (e) {
    return { error: 'The upload could not be read.' };
  }
  if (!meta || meta.status !== 'uploading') return { error: 'No upload is in progress.' };

  const counts = meta.chunks || {};
  if (!Number(counts.aff) || !Number(counts.dic)) {
    return { error: 'Both the .aff and .dic files are required.' };
  }

  const [affHead, dicHead] = await Promise.all([
    kvsGet(chunkKey(id, 'aff', 0)),
    kvsGet(chunkKey(id, 'dic', 0)),
  ]);
  if (typeof affHead !== 'string' || typeof dicHead !== 'string') {
    return { error: 'The upload was incomplete.' };
  }

  // Structural checks, from the heads only.
  if (!/^\s*SET\s+\S+/m.test(affHead.slice(0, 20000))) {
    return { error: 'That .aff file has no SET directive, so it is not a Hunspell affix file.' };
  }
  const firstLine = String(dicHead.split(/\r?\n/)[0] || '').trim();
  if (!Number.isFinite(Number(firstLine)) || Number(firstLine) <= 0) {
    return { error: 'That .dic file does not declare any words.' };
  }

  const bytes = Number(meta.bytes) || 0;
  if (bytes > LIMITS.totalBytes) {
    return { error: `The pair is larger than ${LIMITS.totalBytes / 1024 / 1024} MB.` };
  }

  const finalMeta = {
    ...meta,
    status: 'ready',
    bytes,
    version: 1,
  };
  try {
    await kvsSet(metaKey(id), finalMeta);
  } catch (e) {
    return { error: 'The dictionary manifest could not be stored.' };
  }
  const ids = await readIndex();
  await writeIndex([...ids, id]);
  return { pack: finalMeta };
}

export async function saveLanguagePack({
  name,
  aff,
  dic,
  code = '',
  licence = '',
  uploadedBy = null,
  validate,
}) {
  const affText = String(aff || '');
  const dicText = String(dic || '');
  if (!affText.trim() || !dicText.trim()) {
    return { error: 'Both the .aff and .dic files are required.' };
  }
  const affBytes = Buffer.byteLength(affText, 'utf8');
  const dicBytes = Buffer.byteLength(dicText, 'utf8');
  if (affBytes > LIMITS.affBytes) {
    return { error: `The .aff file is larger than ${LIMITS.affBytes / 1024 / 1024} MB.` };
  }
  if (dicBytes > LIMITS.dicBytes) {
    return { error: `The .dic file is larger than ${LIMITS.dicBytes / 1024 / 1024} MB.` };
  }
  if (affBytes + dicBytes > LIMITS.totalBytes) {
    return { error: `The pair is larger than ${LIMITS.totalBytes / 1024 / 1024} MB.` };
  }

  const existing = await listLanguagePacks();
  if (existing.length >= LIMITS.packs) {
    return { error: `This installation already has ${LIMITS.packs} language packs.` };
  }

  if (typeof validate === 'function') {
    const check = validate(affText, dicText, { code: String(code || '').toLowerCase() });
    if (!check.ok) return { error: `That pair does not load as a dictionary: ${check.reason}` };
  }

  const digest = sha256(`${affText}\u0000${dicText}`);
  const id = `${slug(name)}-${digest.slice(0, 6)}`;
  if (existing.some((pack) => pack.id === id)) {
    return { error: 'That dictionary has already been uploaded.' };
  }

  const chunks = {};
  for (const [kind, text] of [['aff', affText], ['dic', dicText]]) {
    const parts = [];
    for (let index = 0; index < text.length; index += LIMITS.chunkChars) {
      parts.push(text.slice(index, index + LIMITS.chunkChars));
    }
    chunks[kind] = parts.length;
    // A 2.5 MB dictionary is ~25 chunks; one sequential write each is what
    // pushed the upload past the resolver's 25 s limit. Six at a time keeps the
    // write under a second or two without hammering KVS.
    try {
      await mapLimit(parts, 6, (part, index) => kvsSet(chunkKey(id, kind, index), part));
    } catch (e) {
      return { error: 'The dictionary could not be stored.' };
    }
  }

  const meta = {
    id,
    name: String(name || 'Language').slice(0, 60),
    version: 1,
    licence: String(licence || '').slice(0, 200),
    bytes: affBytes + dicBytes,
    chunks,
    sha256: digest,
    uploadedBy: uploadedBy || null,
    uploadedAt: new Date().toISOString(),
  };

  try {
    await kvsSet(metaKey(id), meta);
  } catch (e) {
    return { error: 'The dictionary manifest could not be stored.' };
  }
  const ids = await readIndex();
  await writeIndex([...ids, id]);
  return { pack: meta };
}

/** How many canvases select this language. Deletion is blocked while any do. */
export async function languagePackUsage(id) {
  let entries;
  try {
    entries = await kvsQueryAll(CANVAS_PREFIX, { max: 500 });
  } catch (e) {
    return 0;
  }
  return entries.filter((entry) => {
    const value = entry && entry.value;
    return value && typeof value === 'object' && value.language === id;
  }).length;
}

export async function deleteLanguagePack(id) {
  const meta = await readLanguagePack(id);
  if (!meta) return { error: 'That language pack does not exist.' };

  const inUse = await languagePackUsage(id);
  if (inUse > 0) {
    return {
      error: `${inUse} canvas${inUse === 1 ? '' : 'es'} use this language. Change ${inUse === 1 ? 'it' : 'them'} first.`,
    };
  }

  try {
    for (const kind of ['aff', 'dic']) {
      const text = kind === 'aff' ? meta.aff : meta.dic;
      const count = Math.ceil(text.length / LIMITS.chunkChars) || 0;
      for (let index = 0; index < count; index += 1) {
        await kvsDelete(chunkKey(id, kind, index));
      }
    }
    await kvsDelete(metaKey(id));
  } catch (e) {
    return { error: 'The dictionary could not be deleted.' };
  }
  const ids = await readIndex();
  await writeIndex(ids.filter((entry) => entry !== id));
  return { deleted: id };
}
