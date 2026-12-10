import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import path from 'node:path';

/**
 * M-1 structural guard: the `rg`-style assertion that a future raw-message
 * INTERNAL response fails the suite. Runtime probes cover a handful of paths;
 * this covers every server source file in the three server directories.
 */

const ROOTS = ['src/resolvers', 'src/webtrigger', 'src/lib'];

// `e.message`, `String(e)`, `${e ...}`, and the same forms for err/error.
const RAW_ERROR_MESSAGE = /(?:e|err|error|exception)\.message|String\(\s*(?:e|err|error|exception)\s*\)|\$\{\s*(?:e|err|error|exception)\b[^}]*\}/;
const INTERNAL_CONSTRUCT = /errorResult\(\s*['"]INTERNAL['"]\s*,|errorResponse\(\s*['"]INTERNAL['"]\s*,|code\s*:\s*['"]INTERNAL['"]/g;

function sourceFiles() {
  const files = [];
  for (const root of ROOTS) {
    const dir = path.resolve(root);
    for (const entry of fs.readdirSync(dir, { recursive: true })) {
      if (!entry.endsWith('.js') || entry.endsWith('.test.js')) continue;
      files.push(path.join(dir, entry));
    }
  }
  return files;
}

/** Blank out comments so a doc line mentioning e.message is not a violation. */
function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:])\/\/[^\n]*/g, (line, prefix) => prefix + ' '.repeat(line.length - prefix.length));
}

function lineOf(src, index) {
  return src.slice(0, index).split('\n').length;
}

test('M-1: no server source constructs an INTERNAL message from the caught error', () => {
  const files = sourceFiles();
  assert.ok(files.length > 40, `expected the server tree to be scanned, got ${files.length} files`);
  const violations = [];

  for (const file of files) {
    const src = stripComments(fs.readFileSync(file, 'utf8'));
    src.split('\n').forEach((line, i) => {
      if (/\bINTERNAL\b/.test(line) && RAW_ERROR_MESSAGE.test(line)) {
        violations.push(`${path.relative(process.cwd(), file)}:${i + 1}: ${line.trim()}`);
      }
    });
    // Also catch multi-line constructions such as errorResult(\n 'INTERNAL',\n e.message).
    for (const match of src.matchAll(INTERNAL_CONSTRUCT)) {
      const tail = src.slice(match.index, match.index + 240).split(';')[0];
      if (RAW_ERROR_MESSAGE.test(tail)) {
        violations.push(`${path.relative(process.cwd(), file)}:${lineOf(src, match.index)}: ${tail.trim()}`);
      }
    }
  }

  assert.deepEqual(violations, [], 'an INTERNAL response must not include e.message / String(e) / `${e}`');
});

test('M-1: every resolver define() catch uses internalError with its action name', () => {
  const file = path.resolve('src/resolvers/index.js');
  const src = fs.readFileSync(file, 'utf8');
  const blocks = [...src.matchAll(/resolver\.define\(\s*'([a-zA-Z0-9_]+)'\s*,[\s\S]*?\n\}\);/g)];
  assert.equal(blocks.length, 48, 'all resolver definitions must be checked');
  const missing = [];
  for (const [, name] of blocks) {
    const expected = `return internalError(e, '${name}');`;
    if (!src.includes(expected)) missing.push(`${name}: expected ${expected}`);
  }
  assert.deepEqual(missing, [], 'each resolver catch must log + return the generic contract');
  assert.match(src, /export const handler = resolver\.getDefinitions\(\);/);
});

test('M-1: the webtrigger dispatch catch uses the bare-envelope internalErrorResponse', () => {
  const src = fs.readFileSync(path.resolve('src/webtrigger/api.js'), 'utf8');
  assert.match(src, /catch \(e\) \{\s*return finish\(internalErrorResponse\(e, 'webtrigger'\)\);/);
  assert.ok(!/errorResponse\('INTERNAL'/.test(src), 'no raw INTERNAL errorResponse remains in api.js');
});
