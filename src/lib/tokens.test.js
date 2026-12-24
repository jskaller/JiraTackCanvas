import assert from 'node:assert/strict';
import { resetKvs, kvsKeys, kvsStats } from '../../scripts/test-support/stubs/forge-kvs.mjs';

resetKvs();

// A query parameter gives this test a fresh module instance whose secret
// cache is empty, so the load path actually runs against the reset store.
const url = new URL('./tokens.js', import.meta.url);
url.searchParams.set('test', String(Date.now()));
const { getSigningSecret, generateSessionJwt, verifySessionJwt } = await import(url.href);

const secret = await getSigningSecret();
assert.match(secret, /^[a-f0-9]{64}$/);
assert.equal(kvsKeys().includes('sessionSigningSecret'), false, 'the signing secret is not a plain KVS value');
assert.equal(kvsStats().secretSets, 1, 'the secret is created through the KVS secret API');

const token = await generateSessionJwt({ sub: 'acc-secret-test', scope: 'create' });
const verified = await verifySessionJwt(token);
assert.equal(verified.sub, 'acc-secret-test');

console.log('PASS  session signing secret lives in the KVS secret store');
