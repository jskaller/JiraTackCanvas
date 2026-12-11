import assert from 'node:assert/strict';
import { MAX_ATTACHMENTS_PER_TICKET } from './attachmentLimits.js';
import {
  remainingSlots,
  takeNewFiles,
  clampFilesForRecording,
} from './evidenceSlots.js';

let passed = 0;
let failed = 0;

function check(label, actual, expected) {
  try {
    assert.deepEqual(actual, expected);
    passed += 1;
    console.log(`PASS  ${label}`);
  } catch (e) {
    failed += 1;
    console.error(`FAIL  ${label}\n  expected: ${JSON.stringify(expected)}\n  actual:   ${JSON.stringify(actual)}`);
  }
}

const MAX = MAX_ATTACHMENTS_PER_TICKET;

// The ceiling itself is the contract both sides share (D101). If this number
// moves, the form and `createIssue` must move together.
check('ten per ticket', MAX, 10);

// remainingSlots: files + at most one recording, never negative.
check('remainingSlots: empty form', remainingSlots(0, false), 10);
check('remainingSlots: nine files', remainingSlots(9, false), 1);
check('remainingSlots: ten files', remainingSlots(10, false), 0);
check('remainingSlots: ten files stay at zero', remainingSlots(11, false), 0);
check('remainingSlots: a recording costs one slot', remainingSlots(0, true), 9);
check('remainingSlots: nine files plus a recording', remainingSlots(9, true), 0);
check('remainingSlots: ten files plus a recording stays at zero', remainingSlots(10, true), 0);
check('remainingSlots: negative count is empty', remainingSlots(-4, false), 10);
check('remainingSlots: negative count with a clip', remainingSlots(-4, true), 9);
check('remainingSlots: undefined count', remainingSlots(undefined, false), 10);
check('remainingSlots: null count', remainingSlots(null, false), 10);
check('remainingSlots: NaN count', remainingSlots(NaN, false), 10);
check('remainingSlots: non-numeric count', remainingSlots('many', false), 10);
check('remainingSlots: numeric string count', remainingSlots('9', false), 1);
check('remainingSlots: truthy non-boolean means recording', remainingSlots(0, 'yes'), 9);

// takeNewFiles: how many of a selection fit, and what to tell the reviewer.
check(
  'takeNewFiles: exact fill (9 + 1, no clip)',
  takeNewFiles({ fileCount: 9, hasRecording: false, incoming: 1 }),
  { taken: 1, skipped: 0 },
);
check(
  'takeNewFiles: over-selection is truncated',
  takeNewFiles({ fileCount: 0, hasRecording: false, incoming: 500 }),
  { taken: 10, skipped: 490 },
);
check(
  'takeNewFiles: at the ceiling nothing is taken',
  takeNewFiles({ fileCount: 10, hasRecording: false, incoming: 3 }),
  { taken: 0, skipped: 3 },
);
check(
  'takeNewFiles: a recording leaves room for nine',
  takeNewFiles({ fileCount: 0, hasRecording: true, incoming: 12 }),
  { taken: 9, skipped: 3 },
);
check(
  'takeNewFiles: a clip fills the last slot',
  takeNewFiles({ fileCount: 9, hasRecording: true, incoming: 1 }),
  { taken: 0, skipped: 1 },
);
check(
  'takeNewFiles: zero incoming',
  takeNewFiles({ fileCount: 4, hasRecording: false, incoming: 0 }),
  { taken: 0, skipped: 0 },
);
check(
  'takeNewFiles: negative incoming is not a skip',
  takeNewFiles({ fileCount: 4, hasRecording: false, incoming: -5 }),
  { taken: 0, skipped: 0 },
);
check(
  'takeNewFiles: non-numeric incoming',
  takeNewFiles({ fileCount: 4, hasRecording: false, incoming: 'nope' }),
  { taken: 0, skipped: 0 },
);
check(
  'takeNewFiles: numeric string incoming',
  takeNewFiles({ fileCount: 9, hasRecording: false, incoming: '2' }),
  { taken: 1, skipped: 1 },
);
check(
  'takeNewFiles: missing planner input',
  takeNewFiles({}),
  { taken: 0, skipped: 0 },
);

// clampFilesForRecording: a clip that arrives evicts the files beyond nine.
check('clampFilesForRecording: nine files fit beside a clip', clampFilesForRecording(9), { keep: 9, dropped: 0 });
check('clampFilesForRecording: ten files lose one', clampFilesForRecording(10), { keep: 9, dropped: 1 });
check('clampFilesForRecording: eleven files lose two', clampFilesForRecording(11), { keep: 9, dropped: 2 });
check('clampFilesForRecording: empty list', clampFilesForRecording(0), { keep: 0, dropped: 0 });
check('clampFilesForRecording: negative count', clampFilesForRecording(-1), { keep: 0, dropped: 0 });
check('clampFilesForRecording: undefined count', clampFilesForRecording(undefined), { keep: 0, dropped: 0 });
check('clampFilesForRecording: non-numeric count', clampFilesForRecording('x'), { keep: 0, dropped: 0 });
check('clampFilesForRecording: numeric string count', clampFilesForRecording('11'), { keep: 9, dropped: 2 });

// The invariant that makes the race impossible: after any clamp the list fits
// beside the recording and every file is accounted for (kept or reported).
for (let fileCount = 0; fileCount <= 30; fileCount += 1) {
  const { keep, dropped } = clampFilesForRecording(fileCount);
  const fits = keep <= MAX - 1;
  const accounted = keep + dropped === fileCount;
  check(
    `invariant: clamp(${fileCount}) keeps ${keep} and accounts for all`,
    { fits, accounted, keep, dropped },
    { fits: true, accounted: true, keep, dropped },
  );
}

// Symmetry: with a clip landed, a five-file selection can never push the
// submitted evidence past the ceiling, and no file is lost silently. The clamp
// guarantees at most nine files remain, which is the range exercised here.
for (let files = 0; files <= MAX - 1; files += 1) {
  const room = remainingSlots(files, true);
  const plan = takeNewFiles({ fileCount: files, hasRecording: true, incoming: 5 });
  const submitted = files + 1 + plan.taken;
  check(
    `invariant: ${files} files + clip leave ${room} slot(s), submit ${submitted}`,
    {
      withinCeiling: submitted <= MAX,
      takenWithinRoom: plan.taken <= room,
      accounted: plan.taken + plan.skipped === 5,
    },
    { withinCeiling: true, takenWithinRoom: true, accounted: true },
  );
}

// The selection planner and the clip clamp must agree on the file ceiling.
check(
  'invariant: the planner and the clamp use the same file ceiling',
  remainingSlots(0, true) === clampFilesForRecording(99).keep,
  true,
);

console.log(`\n${passed}/${passed + failed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);
