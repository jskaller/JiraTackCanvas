import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { kvsKeys, readKvsTtl, resetKvs } from '../../../scripts/test-support/stubs/forge-kvs.mjs';
import { resetApi } from '../../../scripts/test-support/stubs/forge-api.mjs';
import { ensureCanvasRecord } from '../../lib/canvasRegistry.js';
import { DRAFT_TTL_DAYS, draftStorageKey, readDraft, writeDraft } from '../../lib/qaWizard.js';
import { qaDraft } from './qaDraft.js';

const PAGE = 'https://shopify.example/pricing?utm_source=mail';

function reviewer(extra = {}) {
  return {
    sub: 'acc-reviewer-1',
    scope: 'create',
    qaAvailable: true,
    permittedProjects: ['TEST'],
    isAdmin: false,
    ...extra,
  };
}

function payload(extra = {}) {
  return { canvasId: canvasKey, pageUrl: PAGE, tool: 'spelling', ...extra };
}

let canvasKey;

beforeEach(async () => {
  resetKvs();
  resetApi();
  const canvas = await ensureCanvasRecord({ name: 'Checkout review' });
  canvasKey = canvas.record.key;
});

const DEFINITION = {
  projectKey: 'test',
  issueTypeId: '10001',
  issueTypeName: 'Task',
  summary: 'Fix the footer',
  parent: { mode: 'existing', epicKey: 'TEST-1' },
  values: {
    priority: '3',
    assignee: { accountId: 'acc-josh', displayName: 'Josh Reviewer' },
    duedate: '2026-12-31',
    labels: 'hero, footer',
  },
};

const FINDING = {
  key: 'spelling:dictionary:wrod',
  rule: 'dictionary',
  severity: 'warning',
  message: '"wrod" -> "word"',
  target: '60% down this page',
  fix: 'Replace with word',
  placement: '60% down this page',
  evidence: { word: 'wrod', sentence: 'A wrod here.', percent: '60' },
};

test('a draft round-trips the ticket definition, staged set and edited description', async () => {
  const saved = await qaDraft(payload({
    op: 'save',
    draft: {
      ticket: DEFINITION,
      staged: [{ label: 'Hero', finding: FINDING }],
      skippedWords: ['Montefiore'],
      descriptionText: 'Manual reviewed description',
      descriptionEdited: true,
      scanAt: '2026-12-18T12:00:00.000Z',
      cycleAt: '2026-12-18T12:00:00.000Z',
    },
  }), reviewer());
  assert.equal(saved.ok, true);
  assert.equal(saved.data.saved, true);
  assert.equal(saved.data.draft.ticket.projectKey, 'TEST');
  assert.equal(saved.data.draft.ticket.values.assignee.accountId, 'acc-josh');

  const read = await qaDraft(payload({ op: 'get' }), reviewer());
  assert.equal(read.ok, true);
  assert.equal(read.data.draft.descriptionText, 'Manual reviewed description');
  assert.equal(read.data.draft.descriptionEdited, true);
  assert.equal(read.data.draft.staged.length, 1);
  assert.equal(read.data.draft.staged[0].label, 'Hero');
  assert.equal(read.data.draft.staged[0].finding.rule, 'dictionary');
  assert.equal(read.data.draft.staged[0].finding.severity, 'warning');
  assert.deepEqual(read.data.draft.skippedWords, ['Montefiore']);
  assert.equal(read.data.draft.scanAt, '2026-12-18T12:00:00.000Z');
});

test('S2-10: a draft record is written with a 30-day TTL', async () => {
  await qaDraft(payload({
    draft: {
      ticket: DEFINITION,
      staged: [{ label: '', finding: FINDING }],
      descriptionText: 'Mine',
    },
  }), reviewer());
  const ttl = readKvsTtl(draftStorageKey('acc-reviewer-1', canvasKey, PAGE, 'spelling'));
  assert.equal(ttl.value, DRAFT_TTL_DAYS);
  assert.equal(ttl.unit, 'DAYS');
});

test('drafts are scoped to reviewer, canvas, page and tool and the key leaks nothing', async () => {
  await qaDraft(payload({
    draft: {
      ticket: DEFINITION,
      staged: [{ label: '', finding: FINDING }],
      descriptionText: 'Mine',
    },
  }), reviewer());

  const keys = kvsKeys();
  const key = keys.find((item) => item.startsWith('qaDraft:'));
  assert.equal(key, draftStorageKey('acc-reviewer-1', canvasKey, PAGE, 'spelling'));
  assert.ok(!key.includes('acc-reviewer-1'));
  assert.ok(!key.includes('shopify.example'));

  assert.equal((await qaDraft(payload({ op: 'get' }), reviewer({ sub: 'acc-other' }))).data.draft, null);
  assert.equal((await qaDraft(payload({ op: 'get', tool: 'grammar' }), reviewer())).data.draft, null);
  assert.equal((await qaDraft(payload({
    op: 'get',
    pageUrl: 'https://shopify.example/about',
  }), reviewer())).data.draft, null);
});

test('clearing removes the draft, and an over-large ticket definition is refused', async () => {
  await qaDraft(payload({
    draft: {
      ticket: DEFINITION,
      staged: [{ label: '', finding: FINDING }],
      descriptionText: 'Mine',
    },
  }), reviewer());
  const cleared = await qaDraft(payload({ op: 'clear' }), reviewer());
  assert.equal(cleared.ok, true);
  assert.equal(cleared.data.cleared, true);
  assert.equal((await qaDraft(payload({ op: 'get' }), reviewer())).data.draft, null);

  const hugeValues = {};
  for (let index = 0; index < 60; index += 1) {
    hugeValues[`customfield_${index}`] = 'x'.repeat(3000);
  }
  const tooLarge = await qaDraft(payload({
    draft: { ticket: { ...DEFINITION, values: hugeValues } },
  }), reviewer());
  assert.equal(tooLarge.ok, false);
  assert.equal(tooLarge.error.code, 'VALIDATION_ERROR');
});

test('stored staged findings are compacted and capped', async () => {
  const longFinding = {
    ...FINDING,
    message: 'x'.repeat(1000),
    evidence: { sentence: 'y'.repeat(2000), word: 'wrod' },
  };
  await qaDraft(payload({
    draft: {
      ticket: DEFINITION,
      staged: Array.from({ length: 130 }, () => ({ label: '', finding: longFinding })),
    },
  }), reviewer());
  const stored = await readDraft('acc-reviewer-1', canvasKey, PAGE, 'spelling');
  assert.equal(stored.staged.length, 100);
  assert.ok(stored.staged[0].finding.message.length <= 300);
  assert.ok(stored.staged[0].finding.evidence.sentence.length <= 300);
});

test('guests, feature-off installations, invalid tools and missing pages are refused', async () => {
  assert.equal((await qaDraft(payload({ op: 'get' }), reviewer({ scope: 'guest_create' }))).error.code, 'INSUFFICIENT_SCOPE');
  assert.equal((await qaDraft(payload({ op: 'get' }), reviewer({ qaAvailable: false }))).error.code, 'UPGRADE_REQUIRED');
  assert.equal((await qaDraft(payload({ op: 'get', tool: 'Bad Tool' }), reviewer())).error.code, 'BAD_REQUEST');
  assert.equal((await qaDraft({ canvasId: canvasKey, tool: 'spelling' }, reviewer())).error.code, 'BAD_REQUEST');
});

test('a draft write failure is reported rather than pretending it saved', async () => {
  const { setKvsFailure } = await import('../../../scripts/test-support/stubs/forge-kvs.mjs');
  setKvsFailure(['qaDraft:']);
  const result = await qaDraft(payload({
    draft: { ticket: DEFINITION, staged: [] },
  }), reviewer());
  assert.equal(result.ok, false);
  assert.equal(result.error.code, 'INTERNAL');
  // direct lib write failure returns null instead of throwing
  const direct = await writeDraft('acc-reviewer-1', canvasKey, PAGE, 'spelling', { ticket: DEFINITION, staged: [] });
  assert.equal(direct, null);
});
