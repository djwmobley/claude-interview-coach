// @ts-check
/**
 * Verification walls render with styles: scan-mode resource blocking is lifted live for the owner's wait and
 * restored afterwards; apply mode never blocks. Fakes only, no DB, no browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { routeDecision } from '../src/browser/session.js';
import { makeRenderControls } from '../src/browser/verify-render.js';
import { createVerifyCoordinator } from '../src/core/detail-verify.js';

const css = { method: 'GET', resourceType: 'stylesheet', url: 'https://challenges.cloudflare.com/c.css' };

describe('routeDecision resource blocking', () => {
  test('apply-mode policy never aborts a stylesheet', () => {
    assert.equal(routeDecision(css, { mode: 'apply', tenantHost: 'x.test', blockedCount: 0 }).allow, true);
  });
  test('scan-mode aborts until allowResources is set, then allows live on the same object', () => {
    const policy = { mode: 'scan', blockedCount: 0, allowResources: false };
    assert.equal(routeDecision(css, policy).allow, false);
    policy.allowResources = true;
    assert.equal(routeDecision(css, policy).allow, true);
    policy.allowResources = false;
    assert.equal(routeDecision(css, policy).allow, false);
  });
});

function fakePage({ widget = false, navMethod = null } = {}) {
  /** @type {any} */ const handlers = {};
  const gotos = [];
  const frame = {};
  return {
    gotos,
    on: (e, h) => { handlers[e] = h; },
    mainFrame: () => frame,
    url: () => 'https://example.test/wall',
    $: async () => (widget ? { boundingBox: async () => ({ width: 300, height: 65 }) } : null),
    goto: async (u) => { gotos.push(u); },
    bringToFront: async () => {},
    navigate(method) {
      handlers.response({ request: () => ({ isNavigationRequest: () => true, frame: () => frame, method: () => method }) });
    },
  };
}

describe('render controls', () => {
  test('setResourceBlock flips the live policy flag', async () => {
    const policy = { mode: 'scan', allowResources: false };
    const c = makeRenderControls(fakePage(), () => policy);
    await c.setResourceBlock(false);
    assert.equal(policy.allowResources, true);
    await c.setResourceBlock(true);
    assert.equal(policy.allowResources, false);
  });
  test('reloads a GET-reached page once', async () => {
    const page = fakePage();
    const c = makeRenderControls(page, () => ({}));
    page.navigate('GET');
    assert.deepEqual(await c.reload(), { reloaded: true });
    assert.deepEqual(page.gotos, ['https://example.test/wall']);
  });
  test('no reload for a POST-reached page', async () => {
    const page = fakePage();
    const c = makeRenderControls(page, () => ({}));
    page.navigate('POST');
    assert.equal((await c.reload()).reloaded, false);
    assert.equal(page.gotos.length, 0);
  });
  test('no reload when a styled Turnstile widget is already present', async () => {
    const page = fakePage({ widget: true });
    const c = makeRenderControls(page, () => ({}));
    assert.equal((await c.reload()).reason, 'widget_present');
    assert.equal(page.gotos.length, 0);
  });
});

describe('coordinator restores the resource block', () => {
  function setup({ clear, notify } = {}) {
    const calls = [];
    const cap = {
      setResourceBlock: async (b) => { calls.push(['block', b]); },
      reload: async () => { calls.push(['reload']); },
      bringToFront: async () => { calls.push(['front']); },
      readJson: async (k) => (k === 'bodyText' ? (clear ? 'Software Engineer job description with plenty of real content '.repeat(30) : 'Additional verification required') : null),
    };
    const v = createVerifyCoordinator({
      capFor: async () => cap, notify: notify ?? (async () => { calls.push(['notify']); }),
      sleep: async () => {}, pollMs: 10, totalCapMs: 30,
    });
    return { calls, v, cap };
  }
  const lastBlock = (calls) => calls.filter((c) => c[0] === 'block').at(-1);

  test('lifts, reloads, fronts, notifies in order, restores on timeout', async () => {
    const { calls, v } = setup();
    const out = await v.onBlocked('cf', { url: 'https://example.test/wall', reason: 'captcha' });
    assert.equal(out, 'deferred');
    assert.deepEqual(calls.slice(0, 4).map((c) => c.join(':')), ['block:false', 'reload', 'front', 'notify']);
    assert.deepEqual(lastBlock(calls), ['block', true]);
  });
  test('restores on cleared', async () => {
    const { calls, v } = setup({ clear: true });
    const out = await v.onBlocked('cf', { url: 'https://example.test/wall', reason: 'captcha' });
    assert.equal(out, 'cleared');
    assert.deepEqual(lastBlock(calls), ['block', true]);
  });
  test('restores when notify throws, and rethrows', async () => {
    const { calls, v } = setup({ notify: async () => { throw new Error('notify down'); } });
    await assert.rejects(v.onBlocked('cf', { url: 'https://example.test/wall', reason: 'captcha' }), /notify down/);
    assert.deepEqual(lastBlock(calls), ['block', true]);
  });
  test('restores on abort', async () => {
    const ac = new AbortController();
    ac.abort();
    const calls = [];
    const cap = { setResourceBlock: async (b) => { calls.push(b); }, readJson: async () => 'x' };
    const v = createVerifyCoordinator({ capFor: async () => cap, notify: async () => {}, sleep: async () => {}, pollMs: 10, totalCapMs: 30, signal: ac.signal });
    await v.onBlocked('cf', { reason: 'captcha' });
    assert.equal(calls.at(-1), true);
  });
});
