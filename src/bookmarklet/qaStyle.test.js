import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

/**
 * The style ratchet (D85).
 *
 * The QA dock had 290 raw hex literals and 94 inline font sizes across 4,000
 * lines: ten colours and five sizes, copied by hand into twelve tools. Tokens
 * and primitives now hold those values, and this test makes that structural
 * rather than aspirational — the counts may fall, never rise.
 *
 * Lower a ceiling when a pass removes literals; never raise one to make a
 * change pass.
 */

const QA = path.resolve('src/bookmarklet/qa.js');

// Recorded after phase 1 (tokens, primitives, shell conversion) and lowered
// after phase 2 restyled the findings list and the detail bar.
const CEILINGS = {
  hex: 10,
  fontSize: 0,
};

function readTool() {
  return fs.readFileSync(QA, 'utf8');
}

test('the QA tools hold no inline font sizes', () => {
  const source = readTool();
  const hits = source.match(/font-size:\s*\d+px/g) || [];
  assert.ok(
    hits.length <= CEILINGS.fontSize,
    `qa.js has ${hits.length} inline font sizes (ceiling ${CEILINGS.fontSize}). `
    + 'Use var(--jt-text-*) so the scale lives in one place.',
  );
});

test('the QA tools hold almost no raw colours', () => {
  const source = readTool();
  const hits = source.match(/#[0-9a-fA-F]{3,8}\b/g) || [];
  assert.ok(
    hits.length <= CEILINGS.hex,
    `qa.js has ${hits.length} raw hex colours (ceiling ${CEILINGS.hex}). `
    + 'Use var(--jt-*) tokens so a colour change reaches every tool.',
  );
});

test('the tokens the tools rely on actually exist', () => {
  const css = fs.readFileSync(path.resolve('src/bookmarklet/styles.css'), 'utf8');
  const required = [
    '--jt-text', '--jt-text-muted', '--jt-text-subtle', '--jt-text-faint',
    '--jt-border', '--jt-surface', '--jt-surface-sunken', '--jt-surface-hover',
    '--jt-primary', '--jt-primary-text', '--jt-primary-wash',
    '--jt-danger-text', '--jt-warning-text', '--jt-success-text',
    '--jt-danger-wash', '--jt-danger-tint', '--jt-danger-border',
    '--jt-warning-wash', '--jt-warning-tint', '--jt-warning-border',
    '--jt-text-2xs', '--jt-text-xs', '--jt-text-sm', '--jt-text-md',
  ];
  const missing = required.filter((name) => !css.includes(`${name}:`));
  assert.deepEqual(missing, [], `styles.css is missing tokens: ${missing.join(', ')}`);
});

test('every token used by qa.js is defined', () => {
  const source = readTool();
  const css = fs.readFileSync(path.resolve('src/bookmarklet/styles.css'), 'utf8');
  const used = new Set((source.match(/var\((--jt-[a-z0-9-]+)\)/g) || [])
    .map((hit) => hit.slice(4, -1)));
  const missing = Array.from(used).filter((name) => !css.includes(`${name}:`));
  assert.deepEqual(missing, [], `qa.js uses undefined tokens: ${missing.join(', ')}`);
});
