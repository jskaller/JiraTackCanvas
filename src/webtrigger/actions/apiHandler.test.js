import assert from 'node:assert/strict';
import { test } from 'node:test';

import { handler } from '../api.js';

test('the webtrigger handler module loads and rejects non-POST requests', async () => {
  const response = await handler({ method: 'GET' }, {});
  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).error.code, 'BAD_REQUEST');
});

test('the webtrigger handler rejects an unknown action without touching Jira', async () => {
  const response = await handler({
    method: 'POST',
    body: JSON.stringify({ action: 'notAnAction', payload: {} }),
  }, {});
  assert.equal(response.statusCode, 400);
  assert.equal(JSON.parse(response.body).error.code, 'BAD_REQUEST');
});
