import assert from 'node:assert/strict';
import { createRecordingAccumulator, RECORD_RESULT_CHUNK_CHARS, RECORD_RESULT_MAX_PIECES } from './recording.js';

/**
 * Chunked record-result relay (D63): a 60-second recording is ~15 MB base64,
 * and one message through the offscreen document, worker, tab and page killed
 * the extension. Large results travel as pieces; the page reassembles them.
 */

const full = `data:video/webm;base64,${'A'.repeat(2500000)}`;
const total = Math.ceil(full.length / RECORD_RESULT_CHUNK_CHARS);
assert.ok(total > 1, 'the fixture must actually chunk');

// In-order reassembly round-trips byte-identically.
{
  const join = createRecordingAccumulator(total);
  let done = false;
  for (let index = 0; index < total; index += 1) {
    done = join.add(index, full.slice(index * RECORD_RESULT_CHUNK_CHARS, (index + 1) * RECORD_RESULT_CHUNK_CHARS));
  }
  assert.equal(done, true);
  assert.equal(join.join(), full);
}

// Out-of-order and duplicate pieces still complete exactly once.
{
  const join = createRecordingAccumulator(3);
  assert.equal(join.add(2, 'c'), false);
  assert.equal(join.add(0, 'a'), false);
  assert.equal(join.add(0, 'a'), false);
  assert.equal(join.add(1, 'b'), true);
  assert.equal(join.add(1, 'b'), true);
  assert.equal(join.join(), 'abc');
}

// Bad indexes never write and never complete.
{
  const join = createRecordingAccumulator(2);
  assert.equal(join.add(-1, 'x'), false);
  assert.equal(join.add(2, 'x'), false);
  assert.equal(join.add(1.5, 'x'), false);
  assert.equal(join.join(), '');
}

// The piece cap bounds a malicious total before any allocation.
assert.ok(RECORD_RESULT_MAX_PIECES <= 128, 'relay stays bounded');

console.log('PASS  recording chunk relay');
