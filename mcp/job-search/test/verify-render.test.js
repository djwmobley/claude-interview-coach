// @ts-check
/**
 * Verification walls render with styles: no mode blocks any resource type. Fakes only, no DB, no browser.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { routeDecision } from '../src/browser/session.js';
import { makeRenderControls } from '../src/browser/verify-render.js';
import { createVerifyCoordinator } from '../src/core/detail-verify.js';

const css = { method: 'GET', resourceType: 'stylesheet', url: 'https://challenges.cloudflare.com/c.css' };

describe('routeDecision resource blocking', () => {
  test('neither mode aborts a stylesheet', () => {
    assert.equal(routeDecision(css, { mode: 'apply', tenantHost: 'x.test', blockedCount: 0 }).allow, true);
    assert.equal(routeDecision(css, { mode: 'scan', blockedCount: 0 }).allow, true);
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

describe('coordinator waits on the page as it is', () => {
  function setup({ clear, notify } = {}) {
    const calls = [];
    const cap = {
      bringToFront: async () => { calls.push(['front']); },
      readJson: async (k) => (k === 'bodyText' ? (clear ? 'Software Engineer job description with plenty of real content '.repeat(30) : 'Additional verification required') : null),
    };
    const v = createVerifyCoordinator({
      capFor: async () => cap, notify: notify ?? (async () => { calls.push(['notify']); }),
      sleep: async () => {}, pollMs: 10, totalCapMs: 30,
    });
    return { calls, v };
  }

  test('fronts then notifies, defers on timeout, never touches resource blocking', async () => {
    const { calls, v } = setup();
    const out = await v.onBlocked('cf', { url: 'https://example.test/wall', reason: 'captcha' });
    assert.equal(out, 'deferred');
    assert.deepEqual(calls.slice(0, 2).map((c) => c.join(':')), ['front', 'notify']);
  });
  test('cleared when the wall text goes away', async () => {
    const { v } = setup({ clear: true });
    assert.equal(await v.onBlocked('cf', { url: 'https://example.test/wall', reason: 'captcha' }), 'cleared');
  });
  test('rethrows when notify throws', async () => {
    const { v } = setup({ notify: async () => { throw new Error('notify down'); } });
    await assert.rejects(v.onBlocked('cf', { url: 'https://example.test/wall', reason: 'captcha' }), /notify down/);
  });
});
