/**
 * Offscreen recorder (D37).
 *
 * Chrome MV3 cannot call chrome.tabCapture.capture from a service worker, and
 * a content script cannot consume the stream id. The standard shape is an
 * offscreen document: the worker gets a stream id for the active tab, this page
 * consumes it with getUserMedia, records WebM, and posts the data URL back.
 *
 * No picker is shown. The stream is restricted to the tab the reviewer is on.
 */
var stream = null;
var recorder = null;
var chunks = [];
var timer = null;
var request = null;

function send(payload) {
  try {
    chrome.runtime.sendMessage(payload, function () {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    // The worker was reloaded; there is nowhere to deliver the result.
  }
}

/**
 * Breadcrumb shared with the worker's trace (D65/D66): the offscreen document
 * can die or hang without telling anyone, so each step is written where a
 * crash cannot erase it.
 */
function trace(step, detail) {
  try {
    chrome.storage.local.set({
      jiratackRecordTrace: { step: 'offscreen:' + String(step), detail: detail ? String(detail) : '', at: Date.now() },
    }, function () {
      void chrome.runtime.lastError;
    });
  } catch (e) {
    // Storage unavailable; nothing to record.
  }
}

function stopStream() {
  if (stream) {
    stream.getTracks().forEach(function (track) {
      try { track.stop(); } catch (e) { /* ignore */ }
    });
    stream = null;
  }
}

function reset() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  recorder = null;
  chunks = [];
}

function finish() {
  var current = request;
  if (!current) return;
  var recorded = chunks;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  recorder = null;
  chunks = [];
  request = null;
  stopStream();
  var blob = new Blob(recorded, { type: 'video/webm' });

  if (!blob.size) {
    send({
      type: 'jiratack-offscreen-error',
      requestId: current.requestId,
      tabId: current.tabId,
      message: 'The recording was empty.',
    });
    return;
  }

  var reader = new FileReader();
  reader.onload = function () {
    var dataUrl = String(reader.result || '');
    // A 60-second recording is ~15 MB base64: one message through the worker,
    // tab and page killed the extension (D63). Small results keep the single
    // message; large ones travel as 1 MB pieces the page reassembles.
    // Keep in step with RECORD_RESULT_CHUNK_CHARS in recording.js.
    var CHUNK_CHARS = 1000000;
    if (dataUrl.length <= CHUNK_CHARS) {
      send({
        type: 'jiratack-offscreen-result',
        requestId: current.requestId,
        tabId: current.tabId,
        dataUrl: dataUrl,
      });
      return;
    }
    var total = Math.ceil(dataUrl.length / CHUNK_CHARS);
    for (var index = 0; index < total; index += 1) {
      send({
        type: 'jiratack-offscreen-result-chunk',
        requestId: current.requestId,
        tabId: current.tabId,
        index: index,
        total: total,
        data: dataUrl.slice(index * CHUNK_CHARS, (index + 1) * CHUNK_CHARS),
      });
    }
  };
  reader.onerror = function () {
    send({
      type: 'jiratack-offscreen-error',
      requestId: current.requestId,
      tabId: current.tabId,
      message: 'The recording could not be read.',
    });
  };
  reader.readAsDataURL(blob);
}

function stop() {
  if (!recorder) return;
  try {
    if (recorder.state !== 'inactive') recorder.stop();
  } catch (e) {
    // The stream may already have ended.
  }
}

/**
 * Release a start that never produced a recorder (hung or denied
 * getUserMedia). Without this, `request` stays set forever and every later
 * recording fails with "already in progress" — a wedged offscreen document
 * that only a reload clears (D64).
 */
function abandon() {
  reset();
  stopStream();
  request = null;
}

function start(message) {
  trace('offscreen-start-received', 'tab ' + message.tabId);
  if (recorder || request) {
    send({
      type: 'jiratack-offscreen-error',
      requestId: message.requestId,
      tabId: message.tabId,
      message: 'A recording is already in progress.',
    });
    return;
  }
  reset();
  request = { requestId: message.requestId, tabId: message.tabId };

  // Mint the stream id HERE, in the context that will consume it (D66). A
  // stream id obtained by the service worker is scoped to the caller, and
  // handing it to this document is what left getUserMedia hanging with no
  // reply at all. The worker still passes one as a fallback for builds where
  // this document cannot call tabCapture.
  obtainStreamId(message.tabId, function (ownId) {
    var streamId = ownId || message.streamId;
    trace('offscreen-stream-id', ownId ? 'own' : (streamId ? 'worker' : 'none'));
    if (!streamId) {
      failStart(message.requestId, message.tabId, 'The current tab could not be captured.');
      return;
    }
    openStream(message, streamId);
  });
}

/** Resolve a stream id from inside the offscreen document, or null. */
function obtainStreamId(tabId, cb) {
  if (!chrome.tabCapture || typeof chrome.tabCapture.getMediaStreamId !== 'function') {
    cb(null);
    return;
  }
  var answered = false;
  function answer(id) {
    if (answered) return;
    answered = true;
    cb(id || null);
  }
  // A callback that never fires must not become another silent hang.
  setTimeout(function () { answer(null); }, 3000);
  try {
    chrome.tabCapture.getMediaStreamId({ targetTabId: tabId }, function (streamId) {
      void chrome.runtime.lastError;
      answer(streamId || null);
    });
  } catch (e) {
    answer(null);
  }
}

/** Report a start failure the same way every other failure is reported. */
function failStart(requestId, tabId, text) {
  request = null;
  reset();
  stopStream();
  trace('offscreen-start-failed', text);
  send({
    type: 'jiratack-offscreen-error',
    requestId: requestId,
    tabId: tabId,
    message: text,
  });
}

function openStream(message, streamId) {
  var video = {
    mandatory: {
      chromeMediaSource: 'tab',
      chromeMediaSourceId: streamId,
    },
  };

  // getUserMedia can hang with neither resolve nor reject (a denied tab
  // capture in some Chromium builds). Without this the document stays
  // "pending" forever and reports nothing, which is exactly the silence that
  // blocked diagnosis (D66).
  var settled = false;
  var gumTimer = setTimeout(function () {
    if (settled) return;
    settled = true;
    failStart(message.requestId, message.tabId, 'The current tab could not be captured.');
  }, 8000);
  function done() {
    if (settled) return false;
    settled = true;
    clearTimeout(gumTimer);
    return true;
  }

  trace('gum-calling');
  navigator.mediaDevices.getUserMedia({ audio: true, video: video })
    .catch(function () {
      trace('gum-audio-failed', 'retrying video-only');
      return navigator.mediaDevices.getUserMedia({ audio: false, video: video });
    })
    .then(function (mediaStream) {
      if (!done()) {
        if (mediaStream) {
          mediaStream.getTracks().forEach(function (track) { try { track.stop(); } catch (e) {} });
        }
        return;
      }
      trace('gum-resolved');
      if (!request || request.requestId !== message.requestId) {
        // Superseded by a stop while the stream was opening: release it
        // instead of recording into the void (D64).
        if (mediaStream) {
          mediaStream.getTracks().forEach(function (track) { try { track.stop(); } catch (e) {} });
        }
        return;
      }
      stream = mediaStream;
      var mimeType = ['video/webm;codecs=vp8,opus', 'video/webm;codecs=vp9,opus', 'video/webm']
        .find(function (type) { return MediaRecorder.isTypeSupported(type); });
      if (!mimeType) {
        finish();
        return;
      }
      recorder = new MediaRecorder(stream, { mimeType: mimeType, videoBitsPerSecond: 1500000 });
      chunks = [];
      recorder.addEventListener('dataavailable', function (event) {
        if (event.data && event.data.size) chunks.push(event.data);
      });
      recorder.addEventListener('stop', finish);
      stream.getVideoTracks().forEach(function (track) {
        track.addEventListener('ended', stop);
      });
      recorder.start();
      timer = setTimeout(stop, 60000);
      send({
        type: 'jiratack-offscreen-started',
        requestId: request.requestId,
        tabId: request.tabId,
      });
    })
    .catch(function (error) {
      // Like the resolve branch, this belongs to the request that opened it:
      // a late rejection must not kill a healthy successor (D64).
      if (!done()) return;
      if (!request || request.requestId !== message.requestId) return;
      var current = request;
      reset();
      stopStream();
      request = null;
      trace('gum-rejected', (error && error.message) || '');
      send({
        type: 'jiratack-offscreen-error',
        requestId: current.requestId,
        tabId: current.tabId,
        message: (error && error.message) || 'The current tab could not be recorded.',
      });
    });
}

chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (!message) return;

  // QA link checker (D51): the service worker has no DOM, so fetched HTML is
  // parsed here and only the links travel back.
  if (message.type === 'jiratack-parse-links') {
    try {
      var doc = new DOMParser().parseFromString(String(message.html || ''), 'text/html');
      var base = String(message.baseUrl || '');
      var seen = {};
      var links = [];
      Array.prototype.forEach.call(doc.querySelectorAll('a[href]'), function (anchor) {
        var raw = anchor.getAttribute('href') || '';
        if (!raw) return;
        var absolute;
        try {
          absolute = new URL(raw, base).toString().split('#')[0];
        } catch (e) {
          return;
        }
        if (!/^https?:\/\//i.test(absolute)) return;
        if (seen[absolute]) return;
        seen[absolute] = true;
        links.push(absolute);
      });
      sendResponse({ ok: true, links: links.slice(0, 500) });
    } catch (e) {
      sendResponse({ ok: false, error: String((e && e.message) || e) });
    }
    return;
  }

  if (message.type === 'jiratack-offscreen-start') {
    start(message);
    sendResponse({ ok: true });
    return;
  }
  if (message.type === 'jiratack-offscreen-stop') {
    // Stops name a request: a watchdog stop for a superseded request must
    // not kill its successor's live recorder (D64).
    if (message.requestId && request && message.requestId !== request.requestId) {
      sendResponse({ ok: true });
      return;
    }
    // A stop with no recorder means the start never finished opening the
    // stream: release the pending request so the next attempt is not
    // poisoned by it (D64). A live recorder stops and reports via finish().
    if (recorder) stop();
    else abandon();
    sendResponse({ ok: true });
  }
});

// Spelling runs here, not in the page: parsing a 2.5 MB dictionary on the
// page's main thread freezes the tab (and Chrome shows "Page Unresponsive").
// The offscreen document has its own thread and persists between scans.
chrome.runtime.onMessage.addListener(function (message, sender, sendResponse) {
  if (message && message.type === 'jiratack-offscreen-dictionary') {
    try {
      if (typeof window.__jiratackRegisterDictionary !== 'function') {
        sendResponse({ ok: false, error: 'The spelling engine did not load.' });
        return false;
      }
      sendResponse(window.__jiratackRegisterDictionary(
        message.language,
        message.aff,
        message.dic,
      ));
    } catch (e) {
      sendResponse({ ok: false, error: (e && e.message) || 'The dictionary did not load.' });
    }
    return false;
  }

  if (!message || message.type !== 'jiratack-offscreen-spelling') return;
  try {
    if (typeof window.__jiratackSpelling !== 'function') {
      sendResponse({ ok: false, error: 'The spelling engine did not load.' });
      return false;
    }
    var result = window.__jiratackSpelling(
      message.blocks,
      message.packs,
      message.language,
      message.dictionary,
    );
    // Counts as well as findings: the page uses them to tell "no typos" from
    // "this dictionary does not match the page".
    sendResponse({
      ok: true,
      blocks: result.blocks,
      checked: result.checked,
      unknown: result.unknown,
      names: result.names,
    });
  } catch (e) {
    sendResponse({ ok: false, error: (e && e.message) || 'The spelling engine failed.' });
  }
  return false;
});
