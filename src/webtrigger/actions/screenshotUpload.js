import crypto from 'crypto';
import { kvs, kvsGet, kvsSet } from '../../lib/kvs.js';
import { errorResult } from '../../lib/errors.js';
import { sanitiseFilename } from '../../shared/filename.js';
import { consumeUploadStart } from '../../lib/uploadQuota.js';

/**
 * Screenshots never travel through a single request. The client uploads
 * base64 chunks (each comfortably under the 240 KiB KVS value limit and the
 * web-trigger body limit), then createIssue receives only `screenshotUploadId`.
 */
import {
  MAX_UPLOAD_BASE64_CHARS,
  UPLOAD_CHUNK_SIZE as CHUNK_SIZE,
  UPLOAD_MAX_CHUNKS as MAX_CHUNKS,
} from '../../shared/attachmentLimits.js';

const TTL_SECONDS = 15 * 60;

function manifestKey(id) {
  return `screenshot:${id}`;
}

function chunkKey(id, index) {
  return `screenshot:${id}:${String(index).padStart(3, '0')}`;
}

function ownerOf(claims) {
  // A guest session's `sub` is the sponsor, so every guest on one invitation
  // would share upload ownership. The session's guestId is the reviewer.
  return (claims && (claims.guestId || claims.sub)) || '';
}

function isUploadId(value) {
  return typeof value === 'string' && /^[a-f0-9]{32}$/.test(value);
}

export async function beginScreenshotUpload(payload, claims) {
  const mimeType = payload && payload.mimeType;
  const size = payload && payload.size;

  // Screenshots and attachments share this pipeline. Jira decides what it will
  // accept; we only guard against nonsense and the transport ceiling.
  if (typeof mimeType !== 'string' || !/^[a-z0-9.+-]+\/[a-z0-9.+-]+$/i.test(mimeType)) {
    return errorResult('VALIDATION_ERROR', 'mimeType is invalid.');
  }
  if (!Number.isInteger(size) || size <= 0
    || size > Math.min(CHUNK_SIZE * MAX_CHUNKS, MAX_UPLOAD_BASE64_CHARS)) {
    return errorResult('VALIDATION_ERROR', 'File is too large for this upload path.');
  }

  // Counted after validation so a malformed request does not spend the quota.
  const quota = await consumeUploadStart(claims);
  if (!quota.ok) {
    return errorResult(
      'RATE_LIMITED',
      `Too many uploads. Wait about ${quota.retryAfterSec} second${quota.retryAfterSec === 1 ? '' : 's'}, then try again.`,
      { retryAfterSec: quota.retryAfterSec },
    );
  }

  const uploadId = crypto.randomBytes(16).toString('hex');
  const manifest = {
    owner: ownerOf(claims),
    mimeType,
    filename: sanitiseFilename(payload && payload.filename, mimeType),
    size,
    chunks: Math.ceil(size / CHUNK_SIZE),
    createdAt: Date.now(),
  };

  try {
    await kvsSet(manifestKey(uploadId), manifest, { ttl: { value: TTL_SECONDS, unit: 'SECONDS' } });
  } catch (e) {
    return errorResult('INTERNAL', 'Could not start the screenshot upload.');
  }

  return { ok: true, data: { uploadId, chunkSize: CHUNK_SIZE } };
}

export async function uploadScreenshotChunk(payload, claims) {
  const uploadId = payload && payload.uploadId;
  const index = payload && payload.index;
  const data = payload && payload.data;

  if (!isUploadId(uploadId)) return errorResult('BAD_REQUEST', 'uploadId is invalid.');
  if (!Number.isInteger(index) || index < 0 || index >= MAX_CHUNKS) {
    return errorResult('BAD_REQUEST', 'chunk index is invalid.');
  }
  if (typeof data !== 'string' || data.length === 0 || data.length > CHUNK_SIZE) {
    return errorResult('VALIDATION_ERROR', 'Chunk is empty or too large.');
  }

  const manifest = await kvsGet(manifestKey(uploadId));
  if (!manifest) return errorResult('NOT_FOUND', 'Screenshot upload not found or expired.');
  if (manifest.owner !== ownerOf(claims)) {
    // Do not reveal whether the upload exists for another owner.
    return errorResult('NOT_FOUND', 'Screenshot upload not found or expired.');
  }
  if (index >= manifest.chunks) return errorResult('BAD_REQUEST', 'chunk index is out of range.');
  // The assembled payload must fit the declared size: a manifest inside the
  // ceiling could otherwise carry chunks that add up past it (RC-5).
  const declaredEnd = Math.min((index + 1) * CHUNK_SIZE, manifest.size);
  if (index * CHUNK_SIZE + data.length > declaredEnd) {
    return errorResult('VALIDATION_ERROR', 'Chunk exceeds the declared upload size.');
  }

  try {
    await kvsSet(chunkKey(uploadId, index), data, { ttl: { value: TTL_SECONDS, unit: 'SECONDS' } });
  } catch (e) {
    return errorResult('INTERNAL', 'Could not store the screenshot chunk.');
  }

  return { ok: true, data: { received: index } };
}

/** Assembles the chunks into a data URL. Owner-scoped; the caller must delete after use. */
export async function readScreenshotUpload(uploadId, claims) {
  if (!isUploadId(uploadId)) {
    return { ok: false, error: errorResult('BAD_REQUEST', 'screenshotUploadId is invalid.') };
  }

  const manifest = await kvsGet(manifestKey(uploadId));
  if (!manifest || manifest.owner !== ownerOf(claims)) {
    return { ok: false, error: errorResult('VALIDATION_ERROR', 'Screenshot upload is missing or expired.') };
  }

  // Chunks are independent reads; doing them together removes the per-chunk
  // round trip from every attachment (D103). Order is preserved by index.
  const parts = await Promise.all(
    Array.from({ length: manifest.chunks }, (_, i) => kvsGet(chunkKey(uploadId, i))),
  );
  if (parts.some((part) => typeof part !== 'string' || part.length === 0)) {
    // The upload will never be readable; drop the chunks now instead of leaving
    // them to the TTL (L-4). The manifest is always present here, so the count
    // is known.
    await deleteScreenshotUpload(uploadId, manifest.chunks);
    return { ok: false, error: errorResult('VALIDATION_ERROR', 'Screenshot upload is incomplete.') };
  }

  return {
    ok: true,
    dataUrl: `data:${manifest.mimeType};base64,${parts.join('')}`,
    mimeType: manifest.mimeType,
    filename: manifest.filename,
    chunkCount: manifest.chunks,
  };
}

export async function deleteScreenshotUpload(uploadId, chunkCount) {
  if (!isUploadId(uploadId)) return;
  const keys = [manifestKey(uploadId)];
  for (let i = 0; i < chunkCount; i += 1) keys.push(chunkKey(uploadId, i));
  await Promise.all(keys.map(async (key) => {
    try {
      await kvs.delete(key);
    } catch (e) {
      // TTL will clean up; never fail the request for this.
    }
  }));
}
