import { kvs, WhereConditions } from '@forge/kvs';
import { recordKvsRead, recordKvsWrite, recordKvsQuery, valueBytes } from './usage.js';

/**
 * Byte attribution for the Phase 1 counters. Every record call is
 * best-effort and never throws: a broken counter must not fail a request.
 * Outside a runWithUsage context the records are no-ops, so unit tests and
 * scripts that touch KVS directly are unaffected.
 */

export { kvs, WhereConditions };

function noteRead(value) {
  try {
    recordKvsRead(valueBytes(value));
  } catch (e) {
    // ignore
  }
}

function noteWrite(value) {
  try {
    recordKvsWrite(valueBytes(value));
  } catch (e) {
    // ignore
  }
}

export async function kvsGet(key) {
  const value = await kvs.get(key);
  noteRead(value);
  return value;
}

export async function kvsSet(key, value, options) {
  const result = await kvs.set(key, value, options);
  noteWrite(value);
  return result;
}

/**
 * Conditional create. `keyPolicy: 'FAIL_IF_EXISTS'` is the only compare-and-set
 * the KVS API actually supports — the older `{ version: { type: 'must_be_missing' } }`
 * shape is silently ignored, which made every "CAS" in this codebase a plain
 * overwrite until 2026-10-31.
 */
export async function kvsSetIfAbsent(key, value, options) {
  const result = await kvs.set(key, value, { ...(options || {}), keyPolicy: 'FAIL_IF_EXISTS' });
  noteWrite(value);
  return result;
}

export async function kvsDelete(key) {
  const result = await kvs.delete(key);
  try {
    recordKvsWrite(0);
  } catch (e) {
    // ignore
  }
  return result;
}

/**
 * KVS rejects list queries at or above 100 rows, so every prefix scan pages
 * with the cursor. `max` keeps the caller's overall ceiling.
 */
export async function kvsQueryAll(prefix, { pageSize = 50, max = 1000 } = {}) {
  const entries = [];
  let cursor = null;
  let pages = 0;
  let bytes = 0;
  do {
    let query = kvs.query().where('key', WhereConditions.beginsWith(prefix)).limit(pageSize);
    if (cursor) query = query.cursor(cursor);
    const page = await query.getMany();
    const results = (page && page.results) || [];
    entries.push(...results);
    pages += 1;
    for (const row of results) {
      bytes += valueBytes(row && row.value);
    }
    cursor = page && page.nextCursor ? page.nextCursor : null;
    if (entries.length >= max) break;
  } while (cursor);
  try {
    recordKvsQuery(pages, bytes);
  } catch (e) {
    // ignore
  }
  return entries.slice(0, max);
}

export async function kvsGetSecret(key) {
  return kvs.getSecret(key);
}

export async function kvsSetSecretIfAbsent(key, value) {
  return kvs.setSecret(key, value, { keyPolicy: 'FAIL_IF_EXISTS' });
}
