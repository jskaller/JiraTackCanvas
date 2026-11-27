/**
 * Trusted Types default policy (news.google.com blank-panel fix).
 *
 * The SDK itself builds DOM with `createElement`/`textContent` and assigns no
 * `innerHTML`, so it runs clean under `require-trusted-types-for 'script'`.
 * The bundled third-party rasterizer (`html2canvas`) still assigns one static
 * probe string (`'&#128104;'.repeat(10)`) during feature detection, and the
 * accessibility engine assigns static style text. Both throw under enforcement
 * without a default policy, which turns every screenshot into `null`.
 *
 * This installs a restrictive `default` policy that allows text-level
 * assignments (no element creation) and rejects anything that could create
 * elements. XSS payloads need `<tag` to create elements, so they still throw;
 * the static probe/CSS strings contain no `<` and pass through unchanged.
 *
 * Creating `default` may throw when the page already defined one or when its
 * `trusted-types` directive allowlists other names; both mean "not ours to
 * set" and fall back to no screenshots, never to a crash.
 */
export function ensureTrustedTypesDefaultPolicy(host) {
  try {
    const scope = host || (typeof window !== 'undefined' ? window : null);
    if (!scope || !scope.trustedTypes) return null;
    if (scope.trustedTypes.defaultPolicy) return scope.trustedTypes.defaultPolicy;
    if (typeof scope.trustedTypes.createPolicy !== 'function') return null;
    return scope.trustedTypes.createPolicy('default', {
      createHTML(input) {
        const str = String(input);
        if (/<\s*[a-zA-Z/#!]/.test(str)) {
          throw new TypeError('JiraTack: HTML element creation blocked by default policy');
        }
        return str;
      },
      createScript(input) {
        throw new TypeError('JiraTack: scripts blocked by default policy');
      },
      createScriptURL(input) {
        throw new TypeError(`JiraTack: script URL blocked by default policy: ${String(input).slice(0, 80)}`);
      },
    });
  } catch {
    return null;
  }
}
