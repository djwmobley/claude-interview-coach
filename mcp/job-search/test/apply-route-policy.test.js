// @ts-check
/**
 * Apply pipeline slice 5, amended spec: session.js's per-page route policy (routeDecision's apply-mode
 * branch) and the full session.js integration -- popup policy inheritance in both directions, apply-mode
 * denial logging + blockedCount, and the CDP target-id marker mechanism (writeTargetMarker/
 * reconcileTargets). No real Chrome, no network: connectSession() is exercised end to end against a fake
 * `chromium` object (session.js's own test seam), never a real CDP connection.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { routeDecision, connectSession } from '../src/browser/session.js';

// ---------------------------------------------------------------------------------------------------
// Pure routeDecision table over both modes.
// ---------------------------------------------------------------------------------------------------

describe('routeDecision: every request loads except non-public hosts (both modes)', () => {
  const policies = {
    scan: { mode: 'scan', blockedCount: 0 },
    apply: { mode: 'apply', tenantHost: 'boards.greenhouse.io', blockedCount: 0 },
  };
  const resourceTypes = ['document', 'stylesheet', 'font', 'image', 'media', 'script'];
  const methods = ['POST', 'PUT', 'PATCH', 'DELETE'];

  for (const [name, policy] of Object.entries(policies)) {
    test(`${name}: stylesheet, font, image, media, script and document GET are allowed`, () => {
      for (const resourceType of resourceTypes) {
        assert.equal(routeDecision({ method: 'GET', resourceType, url: 'https://cdn.third-party.example/a.bin' }, policy).allow, true, resourceType);
      }
    });
    test(`${name}: POST, PUT, PATCH, DELETE to a third-party public host are allowed`, () => {
      for (const method of methods) {
        assert.equal(routeDecision({ method, resourceType: 'xhr', url: 'https://api.third-party.example/x' }, policy).allow, true, method);
      }
    });
    test(`${name}: non-public hosts are denied on every method and resource type`, () => {
      for (const url of ['http://127.0.0.1:7311/x', 'http://localhost/x', 'https://10.0.0.5/x', 'https://[::1]/x', 'https://svc.internal/x', 'http://localhost./x', 'https://foo.local../x']) {
        for (const method of ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']) {
          for (const resourceType of ['document', 'xhr', 'stylesheet', 'image']) {
            const d = routeDecision({ method, resourceType, url }, policy);
            assert.equal(d.allow, false, `${method} ${resourceType} ${url}`);
            assert.equal(d.reason, 'non_public_host');
          }
        }
      }
    });
  }

  test('a public trailing-dot host is allowed', () => {
    assert.equal(routeDecision({ method: 'POST', resourceType: 'xhr', url: 'https://jobs.example.com./apply' }, policies.apply).allow, true);
    assert.equal(routeDecision({ method: 'POST', resourceType: 'xhr', url: 'https://jobs.example.com../apply' }, policies.scan).allow, true);
  });

  test('attachPage({mode:"apply"}) with no tenantHost throws', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium });
    await assert.rejects(() => session.attachPage({ mode: 'apply' }), /tenantHost/);
    await session.closeAll();
  });
});

// ----------------------------------------------------------------------------------------------------
// Fake playwright-core harness: chromium.connectOverCDP -> browser -> context -> pages, with just enough
// CDP-session surface (Target.getTargetInfo / Target.closeTarget) for session.js's target-id marker
// mechanism, and a context 'page' event for popup-inheritance tests.
// ---------------------------------------------------------------------------------------------------

function makeFakePage() {
  /** @type {Record<string, Array<(...a: any[]) => void>>} */
  const listeners = {};
  /** @type {Array<{ pattern: string, handler: (route: any) => any }>} */
  const routes = [];
  const page = {
    /** @type {any} */
    opener: null,
    _closed: false,
    _targetId: null,
    on(evt, cb) { (listeners[evt] ??= []).push(cb); },
    async route(pattern, handler) { routes.push({ pattern, handler }); },
    async unroute() { routes.length = 0; },
    async close() {
      page._closed = true;
      for (const cb of listeners.close ?? []) cb();
    },
    url() { return 'https://example.test/#done'; },
    _routes: routes,
    /** Simulate an incoming network request through the LAST-registered route handler. */
    async simulateRequest({ method, resourceType, url }) {
      const entry = routes[routes.length - 1];
      assert.ok(entry, 'no route handler registered on this fake page');
      /** @type {{ allow: boolean|null, aborted: boolean }} */
      const outcome = { allow: null, aborted: false };
      const route = {
        request: () => ({ method: () => method, resourceType: () => resourceType, url: () => url }),
        continue: () => { outcome.allow = true; },
        abort: () => { outcome.allow = false; outcome.aborted = true; },
      };
      await entry.handler(route);
      return outcome;
    },
  };
  return page;
}

function fakeChromium() {
  /** @type {Array<ReturnType<typeof makeFakePage>>} */
  const openedPages = [];
  /** @type {Array<(p: any) => void>} */
  const pageListeners = [];
  let nextTargetId = 1;
  /** @type {string[]} */
  const closedTargetIds = [];

  const context = {
    pages() { return openedPages.filter((p) => !p._closed); },
    // Real Playwright fires the context 'page' event for pages context.newPage() creates, before newPage()
    // resolves; this fake does the same so session.js's own 'page' handler races attachPage exactly as it
    // does live.
    async newPage() {
      const page = makeFakePage();
      openedPages.push(page);
      for (const cb of pageListeners) cb(page);
      return page;
    },
    on(evt, cb) { if (evt === 'page') pageListeners.push(cb); },
    _firePage(page) { for (const cb of pageListeners) cb(page); },
    async newCDPSession(page) {
      if (!page._targetId) page._targetId = `target-${nextTargetId++}`;
      return {
        async send(method) {
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId: page._targetId } };
          return {};
        },
        async detach() {},
      };
    },
  };
  const browser = {
    contexts() { return [context]; },
    async disconnect() {},
    async newBrowserCDPSession() {
      return {
        async send(method, params) {
          if (method === 'Target.closeTarget') closedTargetIds.push(params.targetId);
          return {};
        },
        async detach() {},
      };
    },
    _closedTargetIds: closedTargetIds,
  };
  return {
    async connectOverCDP() { return browser; },
    _context: context,
    _browser: browser,
    _openedPages: openedPages,
  };
}

/**
 * arm() is fired-and-forgotten from the context 'page' listener, and (assisted Easy Apply) first resolves
 * the page's target id and the awaiting_submit exempt set, so arming takes a few event-loop turns rather
 * than one. Poll until the page has a route handler (bounded).
 * @param {{ _routes: unknown[] }} page
 */
async function waitForArmed(page) {
  for (let i = 0; i < 200 && page._routes.length === 0; i++) await new Promise((r) => { setTimeout(r, 10); });
}

describe('session.js: route policy end to end (fakes, no real Chrome)', () => {
  test('scan-mode page continues a third-party POST and refuses a loopback request', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium });
    const page = await session.attachPage({ mode: 'scan' });
    assert.equal((await page.simulateRequest({ method: 'POST', resourceType: 'xhr', url: 'https://boards.greenhouse.io/acme/submit' })).allow, true);
    assert.equal((await page.simulateRequest({ method: 'GET', resourceType: 'stylesheet', url: 'https://cdn.example.test/a.css' })).allow, true);
    assert.equal((await page.simulateRequest({ method: 'POST', resourceType: 'xhr', url: 'http://127.0.0.1:7311/x' })).allow, false);
    await session.closeAll();
  });

  test('apply-mode page continues third-party requests, refuses non-public hosts, and counts each refusal', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium });
    const page = await session.attachPage({ mode: 'apply', tenantHost: 'boards.greenhouse.io' });
    assert.equal((await page.simulateRequest({ method: 'POST', resourceType: 'xhr', url: 'https://boards.greenhouse.io/acme/submit' })).allow, true);
    assert.equal((await page.simulateRequest({ method: 'POST', resourceType: 'xhr', url: 'https://evil.example/x' })).allow, true);
    assert.equal((await page.simulateRequest({ method: 'PUT', resourceType: 'xhr', url: 'http://localhost:7311/x' })).allow, false);
    assert.equal((await page.simulateRequest({ method: 'DELETE', resourceType: 'xhr', url: 'https://10.0.0.5/x' })).allow, false);
    assert.equal(session.policyFor(page).blockedCount, 2, 'denials are counted on the page policy');
    await session.closeAll();
  });

  test('popup opened from a SCAN page inherits the scan policy', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium });
    const openerPage = await session.attachPage({ mode: 'scan' });
    const popup = makeFakePage();
    popup.opener = async () => openerPage;
    chromium._context._firePage(popup);
    await waitForArmed(popup);
    assert.equal((await popup.simulateRequest({ method: 'POST', resourceType: 'xhr', url: 'https://boards.greenhouse.io/acme/submit' })).allow, true);
    assert.equal((await popup.simulateRequest({ method: 'GET', resourceType: 'document', url: 'http://127.0.0.1:7311/' })).allow, false);
    assert.equal(session.policyFor(popup)?.mode, 'scan');
    await session.closeAll();
  });

  test('popup opened from an APPLY page inherits the apply policy', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium });
    const openerPage = await session.attachPage({ mode: 'apply', tenantHost: 'boards.greenhouse.io' });
    const popup = makeFakePage();
    popup.opener = async () => openerPage;
    chromium._context._firePage(popup);
    await waitForArmed(popup);
    assert.equal(session.policyFor(popup)?.mode, 'apply');
    assert.equal((await popup.simulateRequest({ method: 'POST', resourceType: 'xhr', url: 'https://evil.example/x' })).allow, true);
    assert.equal((await popup.simulateRequest({ method: 'POST', resourceType: 'xhr', url: 'http://127.0.0.1:7311/x' })).allow, false);
    await session.closeAll();
  });

  test('a popup whose opener cannot be resolved defaults to the scan policy, never apply', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium });
    await session.attachPage({ mode: 'apply', tenantHost: 'boards.greenhouse.io' });
    const popup = makeFakePage();
    popup.opener = async () => { throw new Error('cannot resolve'); };
    chromium._context._firePage(popup);
    await waitForArmed(popup);
    assert.equal(session.policyFor(popup)?.mode, 'scan');
    await session.closeAll();
  });
});

describe('session.js: attachPage vs the context page event (PR #74 approver fix)', () => {
  /** @param {number} ms */
  const slowTabs = (ms) => ({
    async exemptTargetIds() { await new Promise((r) => { setTimeout(r, ms); }); return new Set(); },
    async demoteMissing() { return []; },
  });
  test('an apply page from attachPage keeps exactly one route handler and its apply policy after the page event handler finishes', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium, awaitingTabs: slowTabs(30) });
    const page = /** @type {any} */ (await session.attachPage({ mode: 'apply', tenantHost: 'boards.greenhouse.io' }));
    await new Promise((r) => { setTimeout(r, 120); });
    assert.equal(page._routes.length, 1, 'exactly one route handler');
    assert.equal(session.policyFor(page)?.mode, 'apply');
    const allowed = await page.simulateRequest({ method: 'POST', resourceType: 'xhr', url: 'https://boards.greenhouse.io/acme/submit' });
    assert.equal(allowed.allow, true, 'tenant-host POST must be allowed, never post_denied by a late scan re-arm');
    await session.closeAll();
  });
  test('a scan page from attachPage also keeps exactly one route handler', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium, awaitingTabs: slowTabs(30) });
    const page = /** @type {any} */ (await session.attachPage({ mode: 'scan' }));
    await new Promise((r) => { setTimeout(r, 120); });
    assert.equal(page._routes.length, 1);
    assert.equal(session.policyFor(page)?.mode, 'scan');
    await session.closeAll();
  });
});

describe('session.js: CDP target-id marker (apply pipeline slice 5, "no URL-hash markers")', () => {
  /** @type {string} */
  let tmpDir;
  test.beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-target-marker-'));
  });
  test.afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  test('writeTargetMarker records the currently tracked pages\' target ids; reconcileTargets closes them and clears the file', async () => {
    const markerFile = path.join(tmpDir, 'apply-page-targets.json');
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium });
    await session.attachPage({ mode: 'apply', tenantHost: 'boards.greenhouse.io' });
    await session.writeTargetMarker(markerFile);

    const written = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    assert.equal(written.target_ids.length, 1);

    // A FRESH session (simulating the next run, after a crash) reconciles against the marker file left
    // behind by the run above.
    const chromium2 = fakeChromium();
    const session2 = await connectSession({ cdpUrl: 'x', chromium: chromium2 });
    const result = await session2.reconcileTargets(markerFile);
    assert.equal(result.attempted, 1);
    assert.equal(result.closed, 1);
    assert.deepEqual(chromium2._browser._closedTargetIds, written.target_ids);

    const afterReconcile = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    assert.deepEqual(afterReconcile.target_ids, [], 'the marker file must be cleared after reconciling so a target is never retried');

    await session.closeAll();
    await session2.closeAll();
  });

  test('a missing marker file reconciles to zero, never throws', async () => {
    const chromium = fakeChromium();
    const session = await connectSession({ cdpUrl: 'x', chromium });
    const result = await session.reconcileTargets(path.join(tmpDir, 'does-not-exist.json'));
    assert.deepEqual(result, { attempted: 0, closed: 0 });
    await session.closeAll();
  });
});
