// @ts-check
/**
 * The one shared "make sure the dedicated scan Chrome is up" step for every apply entry point.
 *
 * Invariant: any code path that is about to drive the scan Chrome over CDP starts it first when it is not
 * running. src/apply/worker.js's runApplyWorker is the single chokepoint every apply path reaches (the
 * dashboard apply runner via bin/apply.js, bin/auto-apply.js single and multi-candidate paths, the approved
 * driver, the morning Easy Apply and Workday runs, assisted Easy Apply, answer-resume re-drives), so it calls
 * ensureScanChromeGuarded() once, after its gates pass and before any browser work.
 *
 * Two layers:
 *  - ensureScanChrome(): the never-throwing wrapper around bin/scan.js's self-healing launchChrome that
 *    bin/auto-apply.js has always used (moved here unchanged; auto-apply re-exports it).
 *  - ensureScanChromeGuarded(): adds a cheap protocol probe (an already healthy Chrome costs one round trip
 *    and is never touched) and a cross-process launch lock, so two runners starting together launch one
 *    Chrome on the profile, not two. A Chrome that holds the port but does not answer is handled by
 *    launchChrome's bounded self-heal (5 s probes, at most 3 attempts), never an unbounded wait; every
 *    failure is returned as a warning and the caller proceeds to its own clear BROWSER_UNAVAILABLE.
 *
 * The launched Chrome is spawned detached and unref'd by launchChrome, so it outlives this process. Only the
 * dedicated scan profile (SCAN_PROFILE_DIR / SCAN_CDP_URL) is ever used; launchChrome refuses port 9222.
 */
import fs from 'node:fs';
import path from 'node:path';
import { errFields } from './errors.js';
import { probeDevToolsProtocol } from './chrome-launch.js';

export const LAUNCH_LOCK_STALE_MS = 3 * 60 * 1000;
export const LAUNCH_LOCK_WAIT_MS = 90 * 1000;
export const LAUNCH_LOCK_POLL_MS = 500;

/**
 * Never throws: a launch failure or self-heal warning is returned as a warning for the caller to record.
 * @param {import('./config.js').Env} env
 * @param {(f: any) => void} log
 * @param {(env: any, log: any) => Promise<any>} [launchChromeFn] test seam; default is bin/scan.js launchChrome
 * @returns {Promise<Array<{ code: string, severity: 'warning', [k: string]: any }>>}
 */
export async function ensureScanChrome(env, log, launchChromeFn) {
  try {
    const launch = launchChromeFn ?? (await import('../../bin/scan.js')).launchChrome;
    const chrome = await launch(env, log);
    return chrome && chrome.warning ? [chrome.warning] : [];
  } catch (err) {
    const f = errFields(err);
    log({ evt: 'auto_apply_chrome_launch_failed', ...f });
    return [{ code: 'CHROME_LAUNCH_FAILED', severity: 'warning', err_code: f.err_code, err_message: f.err_message }];
  }
}

/**
 * @param {import('./config.js').Env} env
 * @returns {string}
 */
export function launchLockPath(env) {
  return path.join(path.dirname(path.resolve(env.SCAN_PROFILE_DIR)), 'scan-chrome-launch.lock');
}

/**
 * Take the cross-process launch lock (O_EXCL create; a lock older than LAUNCH_LOCK_STALE_MS is a crashed
 * holder and is removed). Resolves a release function, or null when the wait ran out.
 * @param {string} lockPath
 * @param {{ fs?: typeof fs, now?: () => number, sleep?: (ms: number) => Promise<void>, waitMs?: number, staleMs?: number }} [deps]
 * @returns {Promise<(() => void)|null>}
 */
export async function acquireLaunchLock(lockPath, deps = {}) {
  const fsi = deps.fs ?? fs;
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((/** @type {number} */ ms) => new Promise((r) => { setTimeout(r, ms); }));
  const waitMs = deps.waitMs ?? LAUNCH_LOCK_WAIT_MS;
  const staleMs = deps.staleMs ?? LAUNCH_LOCK_STALE_MS;
  const deadline = now() + waitMs;
  for (;;) {
    try {
      fsi.mkdirSync(path.dirname(lockPath), { recursive: true });
      const fd = fsi.openSync(lockPath, 'wx');
      try { fsi.writeSync(fd, JSON.stringify({ pid: process.pid, at: now() })); } finally { fsi.closeSync(fd); }
      return () => { try { fsi.unlinkSync(lockPath); } catch { /* already gone */ } };
    } catch (err) {
      if (/** @type {any} */ (err)?.code !== 'EEXIST') return null;
    }
    try {
      if (now() - fsi.statSync(lockPath).mtimeMs > staleMs) {
        fsi.unlinkSync(lockPath);
        continue;
      }
    } catch { /* vanished between checks: retry the create */ }
    if (now() >= deadline) return null;
    await sleep(LAUNCH_LOCK_POLL_MS);
  }
}

/**
 * Probe, then (only if the scan Chrome is not answering) launch it under the cross-process lock. Never throws.
 * @param {import('./config.js').Env} env
 * @param {(f: any) => void} log
 * @param {{ probe?: (cdpUrl: string, opts?: any) => Promise<boolean>, launchChromeFn?: (env: any, log: any) => Promise<any>, lockDeps?: Parameters<typeof acquireLaunchLock>[1], lockPath?: string }} [deps]
 * @returns {Promise<Array<{ code: string, severity: 'warning', [k: string]: any }>>}
 */
export async function ensureScanChromeGuarded(env, log, deps = {}) {
  const probe = deps.probe ?? probeDevToolsProtocol;
  const healthy = async () => { try { return await probe(env.SCAN_CDP_URL); } catch { return false; } };
  if (await healthy()) return [];
  const release = await acquireLaunchLock(deps.lockPath ?? launchLockPath(env), deps.lockDeps);
  if (!release) {
    log({ evt: 'scan_chrome_launch_lock_timeout' });
    return [{ code: 'CHROME_LAUNCH_FAILED', severity: 'warning', err_code: 'LOCKED', err_message: 'another process held the scan Chrome launch lock past the wait limit' }];
  }
  try {
    // Another runner may have finished launching while this one waited for the lock.
    if (await healthy()) return [];
    return await ensureScanChrome(env, log, deps.launchChromeFn);
  } finally {
    release();
  }
}
