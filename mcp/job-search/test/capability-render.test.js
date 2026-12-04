// @ts-check
/**
 * Every capability built on makeCapability can lift and restore the scan resource block through the verify
 * coordinator (scan-run capFor, the Indeed prepare-phase capFor). Fakes only: no DB, no browser, no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { makeCapability } from '../src/browser/capability.js';
import { createVerifyCoordinator } from '../src/core/detail-verify.js';
import { openLinkedInProbeBrowser } from '../src/apply/linkedin-button-prepare.js';
import { buildRegistry } from '../src/core/urlguard.js';
import { loadConfig } from '../src/core/config.js';

const WALL = 'Additional verification required';

function fakePage(/** @type {string} */ url = 'about:blank') {
  return {
    reloads: 0,
    url: () => url,
    reload: async function () { /** @type {any} */ (this).reloads++; return null; },
    bringToFront: async () => {},
    context: () => ({ pages: () => [] }),
  };
}

/** Wraps a capability copy so each poll records the live policy flag the owner would be seeing. */
function coordinatorFor(/** @type {any} */ cap, /** @type {any} */ policy, /** @type {any[]} */ logs = []) {
  const seen = /** @type {any[]} */ ([]);
  cap.readJson = async () => { seen.push(policy.allowResources); return WALL; };
  const v = createVerifyCoordinator({ capFor: async () => cap, notify: async () => {}, sleep: async () => {}, pollMs: 10, totalCapMs: 30, log: (f) => logs.push(f) });
  return { v, seen };
}

describe('base capability setResourceBlock', () => {
  test('a capability built as scan-run capFor builds it lifts during the wait and restores after', async () => {
    const policy = { mode: 'scan', blockedCount: 0, allowResources: false };
    const page = fakePage();
    const base = makeCapability(/** @type {any} */ (page), { registry: buildRegistry(loadConfig()), source: 'cf', signal: new AbortController().signal, policyFor: () => policy, onPage: async () => {} });
    const { v, seen } = coordinatorFor({ ...base }, policy);
    assert.equal(await v.onBlocked('cf', { url: 'https://example.test/w', reason: 'captcha' }), 'deferred');
    assert.ok(seen.length > 0 && seen.every((x) => x === true), 'block lifted while the owner waits');
    assert.equal(policy.allowResources, false, 'restored afterwards');
    assert.equal(page.reloads, 1, 'reloaded once with styles');
  });

  test('the Indeed prepare-phase capFor capability lifts and restores through the coordinator', async () => {
    const policy = { mode: 'scan', blockedCount: 0, allowResources: false };
    const page = fakePage();
    const session = {
      reconcileTargets: async () => {}, reconcile: async () => {}, closeAll: async () => {},
      attachPage: async () => page, policyFor: () => policy,
    };
    const env = /** @type {any} */ ({ SCAN_CDP_URL: 'http://127.0.0.1:1', JOBSEARCH_LOG_DIR: '.' });
    const b = /** @type {any} */ (await openLinkedInProbeBrowser(/** @type {any} */ (async () => session), env, loadConfig(), () => {}));
    const { v, seen } = coordinatorFor({ ...b.capFor('indeed') }, policy);
    assert.equal(await v.onBlocked('indeed', { url: 'https://www.indeed.com/viewjob?jk=1', reason: 'captcha' }), 'deferred');
    assert.ok(seen.length > 0 && seen.every((x) => x === true));
    assert.equal(policy.allowResources, false);
  });

  test('a capability without policyFor fails loudly, the coordinator logs a warning and the wall still waits', async () => {
    const base = makeCapability(/** @type {any} */ (fakePage()), { registry: buildRegistry(loadConfig()), source: 'cf', signal: new AbortController().signal });
    await assert.rejects(base.setResourceBlock(false), /no page policy/);
    const logs = /** @type {any[]} */ ([]);
    const { v } = coordinatorFor({ ...base }, {}, logs);
    assert.equal(await v.onBlocked('cf', { reason: 'captcha' }), 'deferred');
    assert.ok(logs.some((l) => l.evt === 'detail_verify_render_lift_failed'));
  });

  test('a capability with no setResourceBlock at all logs a warning', async () => {
    const logs = /** @type {any[]} */ ([]);
    const cap = { readJson: async () => WALL };
    const v = createVerifyCoordinator({ capFor: async () => cap, notify: async () => {}, sleep: async () => {}, pollMs: 10, totalCapMs: 30, log: (f) => logs.push(f) });
    await v.onBlocked('cf', { reason: 'captcha' });
    assert.ok(logs.some((l) => l.evt === 'detail_verify_no_resource_block'));
  });
});
