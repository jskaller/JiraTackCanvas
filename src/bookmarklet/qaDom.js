/**
 * JiraTack's own chrome, excluded from scans.
 *
 * The overlay, sidebar and QA panel live in the host document, so a naive
 * `querySelectorAll('a[href]')` or `p, li` sweep sees JiraTack's own UI. That
 * produced real false positives: a selected canvas renders ticket cards with
 * Jira links, and the link checker then reported JiraTack's own links as broken.
 *
 * Every extractor filters through this one predicate so the set of "our nodes"
 * is defined once. Keep it in step with the ids the overlay creates.
 */
const OWN_SELECTOR = [
  '#jiratack-overlay',
  '#jiratack-sidebar',
  '#jiratack-qa-panel',
  '#jiratack-qa-launcher',
  '#jiratack-toast-container',
  '#jiratack-viewport-bar',
  '#jiratack-styles',
  '[id^="jiratack-"]',
].join(', ');

export function isOwnNode(node) {
  if (!node || typeof node.closest !== 'function') return false;
  return Boolean(node.closest(OWN_SELECTOR));
}
