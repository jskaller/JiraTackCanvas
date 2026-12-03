import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Every action the dashboard invokes must exist in the resolver registry.
 *
 * The folder actions were written, unit-tested, and still did nothing in the
 * dashboard: testing the function directly passed while `invoke()` had no
 * `resolver.define` to reach. A new action is two edits — the handler and the
 * registry — and this is the contract between them.
 */

const api = fs.readFileSync(path.resolve('src/custom-ui/dashboard/api.js'), 'utf8');
const resolver = fs.readFileSync(path.resolve('src/resolvers/index.js'), 'utf8');

function invokedNames() {
  return new Set(
    [...api.matchAll(/invoke\(\s*'([a-zA-Z0-9_]+)'/g)].map((match) => match[1]),
  );
}

function definedNames() {
  return new Set(
    [...resolver.matchAll(/resolver\.define\(\s*'([a-zA-Z0-9_]+)'/g)].map((match) => match[1]),
  );
}

test('every dashboard action is defined by the resolver', () => {
  const invoked = invokedNames();
  assert.ok(invoked.size > 10, 'expected to find the dashboard invoke calls');
  const defined = definedNames();
  const missing = [...invoked].filter((name) => !defined.has(name));
  assert.deepEqual(missing, [], `resolver.define is missing: ${missing.join(', ')}`);
});

test('the folder actions are reachable from the dashboard', () => {
  const defined = definedNames();
  ['createCanvasFolder', 'deleteCanvasFolder', 'assignCanvasFolder'].forEach((name) => {
    assert.ok(defined.has(name), `${name} is not defined by the resolver`);
  });
});
