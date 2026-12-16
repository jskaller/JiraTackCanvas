/**
 * How many uploaded files one ticket may carry (D101). Shared because the two
 * sides must agree: the server refuses an eleventh id and the form has to stop
 * the reviewer from selecting one, or the only feedback is a rejected create
 * after every upload has already happened.
 *
 * A screen recording counts as one of these; the screenshot does not (it has
 * its own upload id and is capped separately at one).
 */
export const MAX_ATTACHMENTS_PER_TICKET = 10;

/**
 * The upload transport's own ceiling: base64 chunks of CHUNK_SIZE, at most
 * MAX_CHUNKS of them, each comfortably under the 240 KiB KVS value limit and
 * the web-trigger body limit. Shared because the form's "up to N MB" must be
 * the smaller of Jira's limit and this one, or a file Jira would accept is
 * rejected only after it has been uploaded (L-5).
 */
export const UPLOAD_CHUNK_SIZE = 200 * 1024; // base64 chars per chunk (~150 KiB raw)
export const UPLOAD_MAX_CHUNKS = 72;         // ≈14 MiB base64; the product limit is below that
// What the chunked path can physically carry: base64 expands 3 bytes to 4 chars.
export const TRANSPORT_MAX_UPLOAD_BYTES = Math.floor((UPLOAD_CHUNK_SIZE * UPLOAD_MAX_CHUNKS * 3) / 4);
// What we offer. A whole MiB keeps the form's "Up to N MB" exact; the transport
// could carry 10.55 MiB, and a measured 11,059,200 would display as 11 MB while
// rejecting an 11 MB file.
export const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
// The same ceiling in base64 characters, which is what the upload path counts
// (4 chars per 3 bytes, rounded up).
export const MAX_UPLOAD_BASE64_CHARS = 4 * Math.ceil(MAX_UPLOAD_BYTES / 3);
