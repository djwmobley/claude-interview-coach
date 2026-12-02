import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ensureScanChrome, ensureScanChromeGuarded, acquireLaunchLock, launchLockPath, LAUNCH_LOCK_STALE_MS } from '../src/core/ensure-scan-chrome.js';

const env = { SCAN_CDP_URL: 'http://127.0.0.1:9333', SCAN_PROFILE_DIR: 'C:/x/chrome-scan-profile' };
const noLog = () => {};

/** In-memory stand-in for the lock file operations. */
function fakeFs() {
  const files = new Map();
  return {
    files,
    mkdirSync() {},
    openSync(p) { if (files.has(p)) { const e = new Error('exists'); e.code = 'EEXIST'; throw e; } files.set(p, { mtimeMs: Date.now() }); return 1; },
    writeSync() {},
    closeSync() {},
    unlinkSync(p) { files.delete(p); },
    statSync(p) { const f = files.get(p); if (!f) throw new Error('gone'); return f; },
  };
}

test('ensureScanChrome never throws and reports a launch failure as a warning', async () => {
  const w = await ensureScanChrome(env, noLog, async () => { throw new Error('boom'); });
  assert.equal(w.length, 1);
  assert.equal(w[0].code, 'CHROME_LAUNCH_FAILED');
});

test('guarded: a healthy Chrome is never launched and the lock is never taken', async () => {
  const fsi = fakeFs();
  let launches = 0;
  const w = await ensureScanChromeGuarded(env, noLog, {
    probe: async () => true, launchChromeFn: async () => { launches++; return {}; }, lockDeps: { fs: fsi },
  });
  assert.deepEqual(w, []);
  assert.equal(launches, 0);
  assert.equal(fsi.files.size, 0);
});

test('guarded: a down Chrome is launched once, under the lock, and the lock is released', async () => {
  const fsi = fakeFs();
  let launches = 0;
  const w = await ensureScanChromeGuarded(env, noLog, {
    probe: async () => false,
    launchChromeFn: async () => { launches++; assert.equal(fsi.files.size, 1, 'lock held during launch'); return { warning: null }; },
    lockDeps: { fs: fsi },
  });
  assert.deepEqual(w, []);
  assert.equal(launches, 1);
  assert.equal(fsi.files.size, 0, 'lock released');
});

test('guarded: a Chrome that comes up while waiting for the lock is not launched again', async () => {
  const fsi = fakeFs();
  let probes = 0;
  let launches = 0;
  const w = await ensureScanChromeGuarded(env, noLog, {
    probe: async () => ++probes > 1, // down on the first probe, up on the re-probe under the lock
    launchChromeFn: async () => { launches++; return {}; }, lockDeps: { fs: fsi },
  });
  assert.deepEqual(w, []);
  assert.equal(launches, 0);
  assert.equal(fsi.files.size, 0);
});

test('guarded: a lock held past the wait returns a warning without launching', async () => {
  const fsi = fakeFs();
  const lockPath = launchLockPath(env);
  fsi.files.set(lockPath, { mtimeMs: Date.now() });
  let t = 0;
  let launches = 0;
  const w = await ensureScanChromeGuarded(env, noLog, {
    probe: async () => false, launchChromeFn: async () => { launches++; return {}; },
    lockDeps: { fs: fsi, now: () => t, sleep: async (ms) => { t += ms; }, waitMs: 2000, staleMs: 10 * 60 * 1000 },
  });
  assert.equal(launches, 0);
  assert.equal(w[0].code, 'CHROME_LAUNCH_FAILED');
  assert.equal(w[0].err_code, 'LOCKED');
});

test('the default stale-lock threshold is 60 seconds', async () => {
  assert.equal(LAUNCH_LOCK_STALE_MS, 60000);
  const fsi = fakeFs();
  fsi.files.set('L', { mtimeMs: 0 });
  // 61 s old with the default threshold: reclaimed. 59 s old: still held, so the wait runs out.
  const release = await acquireLaunchLock('L', { fs: fsi, now: () => 61000, sleep: async () => {} });
  assert.equal(typeof release, 'function');
  release();
  fsi.files.set('L', { mtimeMs: 1000 });
  let t = 60000;
  const held = await acquireLaunchLock('L', { fs: fsi, now: () => t, sleep: async (ms) => { t += 1; }, waitMs: 5 });
  assert.equal(held, null);
});

test('acquireLaunchLock removes a stale lock left by a crashed holder', async () => {
  const fsi = fakeFs();
  fsi.files.set('L', { mtimeMs: 0 });
  const release = await acquireLaunchLock('L', { fs: fsi, now: () => 1_000_000, staleMs: 1000, waitMs: 5000, sleep: async () => {} });
  assert.equal(typeof release, 'function');
  release();
  assert.equal(fsi.files.size, 0);
});
