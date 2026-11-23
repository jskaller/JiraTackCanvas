import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';

import { resetKvs, seedKvs, kvsStats } from '../../scripts/test-support/stubs/forge-kvs.mjs';
import { runWithUsage, setUsageContext } from './usage.js';
import { getInstallationConfig, setInstallationConfig, mutateInstallationConfig, resetConfigCache } from './config.js';

function asInstall(installId) {
  return setUsageContext({ claims: { aud: installId }, payload: {} });
}

beforeEach(() => {
  resetKvs();
  resetConfigCache();
});

test('a second read in one container skips KVS', async () => {
  seedKvs({ installationConfig: { projects: { A: {} } } });
  await runWithUsage(async () => {
    asInstall('inst-1');
    const first = await getInstallationConfig();
    const second = await getInstallationConfig();
    assert.deepEqual(first.projects, { A: {} });
    assert.deepEqual(second.projects, { A: {} });
    assert.equal(kvsStats().gets, 1);
  });
});

test('installations never share a cached config', async () => {
  seedKvs({ installationConfig: { projects: { A: {} } } });
  await runWithUsage(async () => {
    asInstall('inst-1');
    await getInstallationConfig();
  });
  // A second container for another site holds that site's own config.
  seedKvs({ installationConfig: { projects: { B: {} } } });
  await runWithUsage(async () => {
    asInstall('inst-2');
    const config = await getInstallationConfig();
    assert.deepEqual(config.projects, { B: {} });
  });
  assert.equal(kvsStats().gets, 2);
});

test('a write replaces the cached copy', async () => {
  seedKvs({ installationConfig: { projects: {} } });
  await runWithUsage(async () => {
    asInstall('inst-1');
    await getInstallationConfig();
    await setInstallationConfig({ projects: { C: {} } });
    const after = await getInstallationConfig();
    assert.deepEqual(after.projects, { C: {} });
    assert.equal(kvsStats().gets, 1);
  });
});

test('mutations read fresh, never the cache', async () => {
  seedKvs({ installationConfig: { projects: { A: {} } } });
  await runWithUsage(async () => {
    asInstall('inst-1');
    await getInstallationConfig();
    // Another container's admin write lands between our read and mutation.
    seedKvs({ installationConfig: { projects: { A: {}, Z: {} } } });
    const next = await mutateInstallationConfig((draft) => {
      draft.projects.NEW = {};
      return draft;
    });
    assert.deepEqual(next.projects, { A: {}, Z: {}, NEW: {} });
  });
});

test('outside a usage context reads go straight through', async () => {
  seedKvs({ installationConfig: { projects: { A: {} } } });
  await getInstallationConfig();
  await getInstallationConfig();
  assert.equal(kvsStats().gets, 2);
});
