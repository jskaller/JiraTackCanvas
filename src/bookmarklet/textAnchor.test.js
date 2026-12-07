import { test } from 'node:test';
import assert from 'node:assert/strict';

import { sameAnchorText } from './textAnchor.js';

test('anchor matching tolerates a <br> newline that Range.toString omits', () => {
  // Selection.toString() reports the line break; Range.toString() concatenates
  // the two text nodes. The switch could not be turned on without this.
  assert.equal(
    sameAnchorText('Schedule appointments,\nview test results and more.', 'Schedule appointments,view test results and more.'),
    true,
  );
});

test('anchor matching still distinguishes different phrases', () => {
  assert.equal(sameAnchorText('Schedule appointments', 'Schedule an appointment'), false);
  assert.equal(sameAnchorText('Original', 'Updated'), false);
});
