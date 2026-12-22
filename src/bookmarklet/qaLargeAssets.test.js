import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  collectLargeAssetIssues,
  LARGE_ASSET_RULE_BY_ID,
  summariseLargeAssets,
} from './qaLargeAssets.js';
import { withKey } from './qaFindings.js';

function fakeImage(id, url, naturalWidth, naturalHeight, renderedWidth, renderedHeight) {
  return {
    nodeType: 1,
    tagName: 'IMG',
    id,
    ownerDocument: null,
    currentSrc: url,
    src: url,
    naturalWidth,
    naturalHeight,
    clientWidth: renderedWidth,
    clientHeight: renderedHeight,
    closest: () => null,
    getBoundingClientRect: () => ({
      width: renderedWidth,
      height: renderedHeight,
    }),
  };
}

test('large assets split oversized and heavy into rule findings with evidence', async () => {
  const previous = {
    document: globalThis.document,
    window: globalThis.window,
    performance: globalThis.performance,
  };
  const urls = {
    hero: 'https://cdn.example/images/hero-banner.png',
    huge: 'https://cdn.example/images/huge-photo.jpg',
    both: 'https://cdn.example/images/double-trouble.png',
  };
  const entries = [
    { name: urls.hero, decodedBodySize: 20 * 1024, transferSize: 20 * 1024 },
    { name: urls.huge, decodedBodySize: 8 * 1024 * 1024, transferSize: 8 * 1024 * 1024 },
    { name: urls.both, decodedBodySize: 4 * 1024 * 1024, transferSize: 4 * 1024 * 1024 },
  ];
  const imgs = [
    fakeImage('hero-banner', urls.hero, 1200, 600, 300, 200),
    fakeImage('huge-photo', urls.huge, 4000, 3000, 4000, 3000),
    fakeImage('double-trouble', urls.both, 1600, 1200, 300, 200),
  ];
  const doc = {
    querySelectorAll(selector) {
      if (selector === 'img') return imgs;
      if (selector.startsWith('#')) {
        return imgs.filter((img) => `#${img.id}` === selector);
      }
      return [];
    },
  };
  imgs.forEach((img) => {
    img.ownerDocument = doc;
  });
  try {
    globalThis.document = doc;
    globalThis.window = { devicePixelRatio: 1 };
    globalThis.performance = { getEntriesByType: () => entries };

    const result = await collectLargeAssetIssues();
    assert.equal(result.ok, true);
    assert.deepEqual(
      result.findings.map((finding) => `${finding.rule}:${finding.evidence.filename}`),
      [
        'oversized:double-trouble.png',
        'oversized:hero-banner.png',
        'heavy:huge-photo.jpg',
        'heavy:double-trouble.png',
      ],
    );

    const doubleFindings = result.findings.filter((finding) => finding.evidence.filename === 'double-trouble.png');
    assert.equal(doubleFindings.length, 2);
    assert.deepEqual(doubleFindings.map((finding) => finding.rule), ['oversized', 'heavy']);
    doubleFindings.forEach((finding) => {
      assert.equal(finding.evidence.src, urls.both);
      assert.equal(finding.evidence.selector, '#double-trouble');
      assert.deepEqual(finding.evidence.intrinsic, { width: 1600, height: 1200 });
      assert.deepEqual(finding.evidence.rendered, { width: 300, height: 200 });
      assert.equal(finding.evidence.bytes, 4 * 1024 * 1024);
      assert.equal(LARGE_ASSET_RULE_BY_ID.has(finding.rule), true);
    });

    const oversized = result.findings.find((finding) => finding.evidence.filename === 'hero-banner.png');
    assert.equal(oversized.message, 'Drawn at 300px but the file is 1200px wide');
    assert.equal(oversized.fix, 'Serve an image near 320px');
    assert.equal(oversized.evidence.bytes, 20 * 1024);
    assert.equal(oversized.evidence.selector, '#hero-banner');

    const heavy = result.findings.find((finding) => finding.evidence.filename === 'huge-photo.jpg');
    assert.match(heavy.message, /^8192 KB at .* bytes\/pixel$/);
    assert.equal(heavy.fix, 'Compress it at a lower quality');

    assert.equal(withKey('assets', oversized).rule, 'oversized');
    assert.equal(withKey('assets', heavy).rule, 'heavy');
    assert.equal(withKey('assets', oversized).key.split('\u001f').slice(0, 3).join('|'), `assets|oversized|${urls.hero}`);

    assert.equal(summariseLargeAssets(result), '4 issues across 2 rules');
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
  }
});

test('large asset summary handles empty, singular and plural results', () => {
  assert.equal(summariseLargeAssets(null), 'Could not scan');
  assert.equal(summariseLargeAssets({ ok: true, note: 'No loaded images to check.' }), 'No images to check');
  assert.equal(summariseLargeAssets({ ok: true, findings: [] }), 'No oversized assets');
  assert.equal(
    summariseLargeAssets({ ok: true, findings: [{ rule: 'oversized' }] }),
    '1 issue across 1 rule',
  );
  assert.equal(
    summariseLargeAssets({
      ok: true,
      findings: [{ rule: 'oversized' }, { rule: 'oversized' }, { rule: 'heavy' }],
    }),
    '3 issues across 2 rules',
  );
});
