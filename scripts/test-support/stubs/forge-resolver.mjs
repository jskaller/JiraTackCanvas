/**
 * In-memory `@forge/resolver` for dispatch-level tests.
 *
 * Node's CJS/ESM interop exposes the real package's exports as a namespace
 * object, so `import Resolver from '@forge/resolver'` is not constructible in a
 * plain process. This stub mirrors `Resolver.getDefinitions()` from
 * @forge/resolver 1.8.0 (define/getFunction/sanitizeObject + the mapping of
 * `call`/`context`/`backendRuntimePayload` onto the callback request), with one
 * deliberate difference: the context is passed by prototype instead of being
 * spread. A spread would eagerly invoke accessors (and swallow the fact that
 * they are lazy), whereas the real platform hands the callback a context whose
 * `userAccess` read can fail. Keeping accessors lazy lets a test reach the
 * resolver wrapper's catch, which is the layer M-1 changed.
 *
 * Nothing in the existing suite imports `src/resolvers/index.js`, so mapping
 * this specifier in hooks.mjs does not perturb any existing test.
 */

export class Resolver {
  constructor() {
    this.functions = {};
  }

  define(functionKey, cb) {
    if (!cb || typeof cb !== 'function') {
      throw new Error(`Resolver definition '${functionKey}' callback must be a 'function'. Received '${typeof cb}'.`);
    }
    if (functionKey in this.functions) {
      throw new Error(`Resolver definition '${functionKey}' already exists.`);
    }
    this.functions[functionKey] = cb;
    return this;
  }

  getFunction(functionKey) {
    if (functionKey in this.functions) return this.functions[functionKey];
    throw new Error(`Resolver has no definition for '${functionKey}'.`);
  }

  sanitizeObject(object) {
    return JSON.parse(JSON.stringify(object));
  }

  getDefinitions() {
    return async ({ call: { functionKey, payload, jobId }, context }, backendRuntimePayload) => {
      const cb = this.getFunction(functionKey);
      const ctx = Object.create(context && typeof context === 'object' ? context : {});
      Object.assign(ctx, {
        installContext: backendRuntimePayload?.installContext,
        accountId: backendRuntimePayload?.principal?.accountId,
        license: backendRuntimePayload?.license,
        jobId,
        installation: backendRuntimePayload?.installation,
      });
      const result = await cb({ payload: payload || {}, context: ctx });
      if (typeof result === 'object') return this.sanitizeObject(result);
      return result;
    };
  }
}

export function makeResolver(handlers) {
  const resolver = new Resolver();
  for (const key of Object.keys(handlers)) resolver.define(key, handlers[key]);
  return resolver.getDefinitions();
}

export default Resolver;
