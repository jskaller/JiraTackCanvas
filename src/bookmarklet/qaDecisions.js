/**
 * Review decisions (QA pack, tranche 1).
 *
 * Pure state transitions for Keep / Stet. Storage comes later: the server copy
 * is per reviewer and the browser keeps a cache, but neither is this module's
 * business. Keeping it pure means the rules can be tested without a browser, a
 * server or a network.
 *
 * "Stet" is the proofreading mark: let it stand. A stetted finding is accepted
 * as-is and is not raised; it stays visible so the reviewer can change their
 * mind after a re-run.
 */

export const DECISION = Object.freeze({
  OPEN: 'open',
  KEPT: 'kept',
  STET: 'stet',
});

const VALID = new Set([DECISION.KEPT, DECISION.STET]);

export function emptyDecisions() {
  return { decisions: {}, suppressedRules: {} };
}

function normalise(state) {
  if (!state || typeof state !== 'object') return emptyDecisions();
  const decisions = state.decisions && typeof state.decisions === 'object' ? state.decisions : {};
  const suppressedRules = state.suppressedRules && typeof state.suppressedRules === 'object'
    ? state.suppressedRules
    : {};
  return { decisions: { ...decisions }, suppressedRules: { ...suppressedRules } };
}

export function decisionFor(state, key) {
  if (!key) return DECISION.OPEN;
  const entry = normalise(state).decisions[key];
  return entry && VALID.has(entry.state) ? entry.state : DECISION.OPEN;
}

/** Returns a new state. Setting OPEN clears the decision and its metadata. */
export function setDecision(state, key, decision, meta = {}) {
  const next = normalise(state);
  if (!key) return next;
  if (decision === DECISION.OPEN) {
    delete next.decisions[key];
    return next;
  }
  if (!VALID.has(decision)) return next;
  next.decisions[key] = {
    state: decision,
    reason: meta.reason || null,
    by: meta.by || null,
    at: meta.at || new Date().toISOString(),
  };
  return next;
}

export function clearDecision(state, key) {
  return setDecision(state, key, DECISION.OPEN);
}

export function isRuleSuppressed(state, rule) {
  if (!rule) return false;
  return Object.prototype.hasOwnProperty.call(normalise(state).suppressedRules, String(rule));
}

export function suppressRule(state, rule, meta = {}) {
  const next = normalise(state);
  if (!rule) return next;
  next.suppressedRules[String(rule)] = {
    reason: meta.reason || null,
    by: meta.by || null,
    at: meta.at || new Date().toISOString(),
  };
  return next;
}

export function unsuppressRule(state, rule) {
  const next = normalise(state);
  if (rule) delete next.suppressedRules[String(rule)];
  return next;
}

/** Findings with their decision attached, minus any rule the reviewer muted. */
export function annotate(findings, state) {
  return (Array.isArray(findings) ? findings : [])
    .filter((finding) => !isRuleSuppressed(state, finding && finding.rule))
    .map((finding) => ({ finding, decision: decisionFor(state, finding && finding.key) }));
}

export function tally(findings, state) {
  const rows = annotate(findings, state);
  const counts = { total: rows.length, kept: 0, stet: 0, open: 0, suppressed: 0 };
  rows.forEach(({ decision }) => {
    if (decision === DECISION.KEPT) counts.kept += 1;
    else if (decision === DECISION.STET) counts.stet += 1;
    else counts.open += 1;
  });
  const all = Array.isArray(findings) ? findings.length : 0;
  counts.suppressed = all - rows.length;
  return counts;
}

/** The set that becomes a QA subtask. */
export function keptFindings(findings, state) {
  return annotate(findings, state)
    .filter((row) => row.decision === DECISION.KEPT)
    .map((row) => row.finding);
}

/**
 * Drops decisions the page no longer produces, once they are older than
 * `maxAgeMs`. A decision with no readable timestamp is kept: losing a reviewer's
 * work is worse than carrying a stale entry.
 */
export function pruneDecisions(state, liveKeys, options = {}) {
  const now = typeof options.now === 'number' ? options.now : Date.now();
  const maxAgeMs = typeof options.maxAgeMs === 'number'
    ? options.maxAgeMs
    : 30 * 24 * 60 * 60 * 1000;
  const live = liveKeys instanceof Set ? liveKeys : new Set(liveKeys || []);
  const next = normalise(state);

  Object.keys(next.decisions).forEach((key) => {
    if (live.has(key)) return;
    const entry = next.decisions[key];
    const at = entry && entry.at ? Date.parse(entry.at) : NaN;
    if (Number.isFinite(at) && now - at > maxAgeMs) delete next.decisions[key];
  });

  return next;
}
