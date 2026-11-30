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

// A stub page world for the session-flag tests. Timers queue in registration
// order (start timeout, then start post), so index the one the test means.
function stubPageWorld() {
  const posted = [];
  const listeners = {};
  const timers = [];
  const stubWindow = {
    top: null,
    addEventListener: (type, fn) => { listeners[type] = fn; },
    removeEventListener: (type) => { delete listeners[type]; },
    postMessage: (data) => { posted.push(data); },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  };
  stubWindow.top = stubWindow;
  return { posted, listeners, timers, stubWindow };
}

function useStubWorld(world) {
  const hadWindow = Object.hasOwn(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = world.stubWindow;
  return () => {
    if (hadWindow) globalThis.window = previous;
    else delete globalThis.window;
  };
}

// The page posts a trace request and a start per attempt, so the newest
// request id is the last posted message's, never a fixed index.
function lastRequestId(world) {
  const last = world.posted[world.posted.length - 1];
  return last ? last.requestId : null;
}

// Transient contention and mid-recording failures must NOT mark the path:
// the flag is session-sticky, so a false mark degrades every later ticket.
{
  const world = stubPageWorld();
  const restore = useStubWorld(world);
  try {
    const recording = await import('./recording.js?failfast-transient=1');
    assert.equal(recording.isTabRecordingBroken(), false);

    let firstError = null;
    recording.recordCurrentTab({ onError: (message) => { firstError = message; } });
    world.timers[1]();
    const firstId = lastRequestId(world);
    world.listeners.message({
      source: world.stubWindow,
      data: {
        source: 'jiratack',
        type: 'jiratack-record-error',
        requestId: firstId,
        message: 'A recording is already in progress.',
      },
    });
    assert.match(firstError || '', /already in progress/);
    assert.equal(recording.isTabRecordingBroken(), false);

    let secondError = null;
    recording.recordCurrentTab({ onError: (message) => { secondError = message; } });
    world.timers[3]();
    const secondId = lastRequestId(world);
    world.listeners.message({
      source: world.stubWindow,
      data: { source: 'jiratack', type: 'jiratack-record-started', requestId: secondId },
    });
    world.listeners.message({
      source: world.stubWindow,
      data: {
        source: 'jiratack',
        type: 'jiratack-record-error',
        requestId: secondId,
        message: 'The recording could not be read.',
      },
    });
    assert.match(secondError || '', /could not be read/);
    assert.equal(recording.isTabRecordingBroken(), false);
  } finally {
    restore();
  }
}

// The tab path can be dead while the worker otherwise lives. A proven failure
// fails fast for the rest of the session so the caller falls back to the
// picker at once instead of hanging 6 seconds per attempt (D63).
{
  const world = stubPageWorld();
  const restore = useStubWorld(world);
  try {
    const recording = await import('./recording.js?failfast-unavailable=1');
    assert.equal(recording.isTabRecordingBroken(), false);

    let firstError = null;
    recording.recordCurrentTab({ onError: (message) => { firstError = message; } });
    // Run only the deferred start post; the start timeout stays queued.
    assert.equal(world.timers.length, 2);
    world.timers[1]();
    // The attempt posts a trace request, then the start.
    assert.equal(world.posted.length, 2);
    assert.equal(world.posted[0].type, 'record-trace');
    assert.equal(world.posted[1].type, 'record-start');
    const firstId = lastRequestId(world);
    // The worker reports tab recording unavailable: the page fails over.
    world.listeners.message({
      source: world.stubWindow,
      data: {
        source: 'jiratack',
        type: 'jiratack-record-error',
        requestId: firstId,
        message: 'Current-tab recording is not available in this browser.',
      },
    });
    assert.match(firstError || '', /not available/);
    assert.equal(recording.isTabRecordingBroken(), true);

    // The next ticket skips the dead path: no post, deferred error, and the
    // form's controller already exists so the dummy cannot corrupt it.
    let secondError = null;
    const controller = recording.recordCurrentTab({ onError: (message) => { secondError = message; } });
    assert.ok(controller && typeof controller.stop === 'function');
    assert.equal(world.posted.length, 2);
    assert.equal(secondError, null);
    world.timers[world.timers.length - 1]();
    assert.ok(secondError, 'fails fast without posting');
  } finally {
    restore();
  }
}

// A start that never answers marks the path broken too (fresh module state).
// Registration order is start timeout, then start post: run both in real
// order and assert the stop names the same request the start did.
{
  const world = stubPageWorld();
  const restore = useStubWorld(world);
  try {
    const fresh = await import('./recording.js?failfast-timeout=1');
    assert.equal(fresh.isTabRecordingBroken(), false);
    let error = null;
    fresh.recordCurrentTab({ onError: (message) => { error = message; } });
    assert.equal(world.timers.length, 2);
    world.timers[1]();
    assert.equal(world.posted.length, 2);
    assert.equal(world.posted[1].type, 'record-start');
    const startedId = lastRequestId(world);
    world.timers[0]();
    assert.ok(error, 'times out');
    assert.equal(fresh.isTabRecordingBroken(), true);
    // The timeout also releases any pending offscreen start, for the same id.
    const stops = world.posted.filter((message) => message.type === 'record-stop');
    assert.equal(stops.length, 1);
    assert.equal(stops[0].requestId, startedId);
  } finally {
    restore();
  }
}

console.log('PASS  recording chunk relay');
