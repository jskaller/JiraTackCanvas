/**
 * Current-tab recording for the extension (D37).
 *
 * Chrome will not let a page skip the display picker for getDisplayMedia, so
 * the extension records the active tab through chrome.tabCapture instead. The
 * page world cannot call chrome APIs; this module talks to bridge.js, which
 * relays to the background worker and an offscreen doc.
 *
 * The bookmarklet has no extension APIs and keeps the display picker.
 */
import { jlog } from './jlog.js';

const START_TIMEOUT_MS = 6000;

// A 60-second recording is ~15 MB base64: one `jiratack-record-result`
// message through the offscreen document, worker, tab and page killed the
// extension (D63). Large results travel as 1 MB pieces instead; small ones
// keep the single message. Pure reassembly: out-of-order and duplicate
// pieces are tolerated, completion is exact-count.
export const RECORD_RESULT_CHUNK_CHARS = 1000000;
export const RECORD_RESULT_MAX_PIECES = 128;

export function createRecordingAccumulator(total) {
  const pieces = new Array(total);
  let received = 0;
  return {
    add(index, data) {
      if (!Number.isInteger(index) || index < 0 || index >= total) return false;
      if (pieces[index] !== undefined) return received === total;
      pieces[index] = typeof data === 'string' ? data : String(data || '');
      received += 1;
      return received === total;
    },
    join() {
      return pieces.map((piece) => piece || '').join('');
    },
  };
}

export function supportsTabRecording(config) {
  return Boolean(
    config
    && config.channel === 'extension'
    // Escape hatch (D69): `?jiratack_record=picker` forces the in-page
    // recorder inside the extension. It exists because the silent path and
    // the bridge transport are separate failure domains, and only one of them
    // can be exercised this way.
    && config.recordMode !== 'picker'
    && typeof window !== 'undefined'
    && window.top === window,
  );
}

// The tab path can be dead while the worker otherwise lives (tab-media calls
// that never answer: no error, no result). Retrying it every ticket means a
// 6-second hang per attempt — and repeated pokes at whatever is crashing.
// Once it proves broken, fail fast for the rest of the page session so the
// caller falls back to the picker at once (D63). A page reload resets it.
let tabRecordingBroken = false;

export function isTabRecordingBroken() {
  return tabRecordingBroken === true;
}

export function recordCurrentTab(options = {}) {
  const { onStatus, onResult, onError, mode } = options;
  if (tabRecordingBroken) {
    // Deferred like every other failure: the caller assigns the returned
    // controller first, and a synchronous onError would corrupt it (the form
    // keeps a truthy dummy and the picker it opened is orphaned).
    jlog('[JiraTack] recording: tab path known-broken this session, failing fast');
    let cancelled = false;
    if (onError) {
      window.setTimeout(() => {
        if (!cancelled) onError('The current tab could not be recorded.');
      }, 0);
    }
    return {
      stop() { cancelled = true; },
      destroy() { cancelled = true; },
    };
  }
  const requestId = `rec-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  let done = false;
  let started = false;
  let startTimer = null;
  let postTimer = null;
  let watchdog = null;
  let accumulator = null;
  let accumulatorTotal = 0;

  function cleanup() {
    window.removeEventListener('message', onMessage);
    accumulator = null;
    accumulatorTotal = 0;
    if (startTimer) {
      window.clearTimeout(startTimer);
      startTimer = null;
    }
    if (postTimer) {
      window.clearTimeout(postTimer);
      postTimer = null;
    }
    if (watchdog) {
      window.clearTimeout(watchdog);
      watchdog = null;
    }
  }

  function finish(dataUrl) {
    if (done) return;
    done = true;
    cleanup();
    if (onResult) onResult(dataUrl);
  }

  function fail(message) {
    if (done) return;
    done = true;
    cleanup();
    jlog(`[JiraTack] recording: failed (${message || 'Recording failed.'})`);
    if (onError) onError(message);
  }

  function onMessage(event) {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.source !== 'jiratack' || data.requestId !== requestId) return;

    if (data.type === 'jiratack-record-trace-result') {
      const trace = data.trace;
      // The worker's breadcrumb is overwritten by every API call, so it is
      // usually just the last successful request, not a death. Report it as
      // activity and say nothing when it is only API traffic (D65).
      if (trace && trace.step && trace.step.indexOf('api:') !== 0) {
        const when = trace.at ? new Date(trace.at).toISOString().slice(11, 19) : '?';
        jlog(`[JiraTack] recording: last extension activity "${trace.step}"${trace.detail ? ` (${trace.detail})` : ''} at ${when}`);
      }
      return;
    }
    if (data.type === 'jiratack-record-started') {
      started = true;
      if (startTimer) {
        window.clearTimeout(startTimer);
        startTimer = null;
      }
      jlog('[JiraTack] recording: tab capture started');
      if (onStatus) onStatus('recording');
      // The offscreen recorder caps at 60s; allow a margin for encoding.
      watchdog = window.setTimeout(() => {
        jlog('[JiraTack] recording: result timed out waiting for the extension');
        fail('The recording did not finish. Try again.');
      }, 70000);
      return;
    }
    if (data.type === 'jiratack-record-result') {
      const bytes = typeof data.dataUrl === 'string' ? data.dataUrl.length : 0;
      jlog(`[JiraTack] recording: single result ${(bytes / 1048576).toFixed(1)} MB`);
      finish(data.dataUrl || null);
      return;
    }
    if (data.type === 'jiratack-record-result-chunk') {
      const total = Number(data.total);
      const index = Number(data.index);
      if (!Number.isInteger(total) || total < 1 || total > RECORD_RESULT_MAX_PIECES) return;
      if (!Number.isInteger(index)) return;
      if (!accumulator || accumulatorTotal !== total) {
        accumulator = createRecordingAccumulator(total);
        accumulatorTotal = total;
        jlog(`[JiraTack] recording: receiving ${total} pieces`);
      }
      if (accumulator.add(index, data.data)) {
        const joined = accumulator.join();
        accumulator = null;
        accumulatorTotal = 0;
        jlog(`[JiraTack] recording: relay complete ${(joined.length / 1048576).toFixed(1)} MB in ${total} pieces`);
        finish(joined || null);
      }
      return;
    }
    if (data.type === 'jiratack-record-error') {
      const reason = data.message || 'Recording failed.';
      // The worker says tab recording is unavailable here (or never answers
      // at all): remember it so the next ticket skips the 6-second hang and
      // the repeated poke at the broken path (D63). Transient contention
      // ("already in progress") and mid-recording failures never mark it.
      if (/not available|could not be (captured|recorded)/i.test(reason)) {
        tabRecordingBroken = true;
      }
      fail(reason);
    }
  }

  window.addEventListener('message', onMessage);

  startTimer = window.setTimeout(() => {
    if (!started) {
      jlog('[JiraTack] recording: start timed out waiting for the extension');
      tabRecordingBroken = true;
      // Release any pending offscreen start so the next attempt is not
      // poisoned by it (the offscreen stop clears a recorder-less request).
      try {
        window.postMessage({ source: 'jiratack', type: 'record-stop', requestId }, '*');
      } catch (e) {
        // The extension is gone; the start timeout already reported it.
      }
      fail('The current tab could not be recorded.');
    }
  }, START_TIMEOUT_MS);

  // Defer so the returned controller exists before any synchronous failure.
  postTimer = window.setTimeout(() => {
    postTimer = null;
    if (done) return;
    try {
      jlog('[JiraTack] recording: start posted to the extension');
      // Ask where the previous attempt died before starting this one: the
      // worker's breadcrumb survives a crash (D65).
      window.postMessage({ source: 'jiratack', type: 'record-trace', requestId }, '*');
      window.postMessage({ source: 'jiratack', type: 'record-start', requestId, mode: mode || null }, '*');
    } catch (e) {
      fail('The current tab could not be recorded.');
    }
  }, 0);

  return {
    stop() {
      if (done) return;
      if (onStatus) onStatus('stopping');
      try {
        jlog('[JiraTack] recording: stop posted to the extension');
        window.postMessage({ source: 'jiratack', type: 'record-stop', requestId }, '*');
      } catch (e) {
        // The extension was reloaded; the start timeout will report it.
      }
    },
    destroy() {
      if (done) return;
      try {
        window.postMessage({ source: 'jiratack', type: 'record-stop', requestId }, '*');
      } catch (e) {
        // ignore
      }
      done = true;
      cleanup();
    },
  };
}
