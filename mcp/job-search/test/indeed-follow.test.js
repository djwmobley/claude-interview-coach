// @ts-check
/**
 * Indeed company-site follow: gotoRawOnPage (src/apply/linkedin-button-probe.js), the pure URL checks and
 * followIndeedListing (src/apply/indeed-follow.js). Fakes only: no browser, no network, no real DNS.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { gotoRawOnPage } from '../src/apply/linkedin-button-probe.js';
import { adaptPlaywrightPage } from '../src/apply/linkedin-button-prepare.js';
import { isIndeedApplyStartUrl, acceptFollowedUrl, followIndeedListing, indeedListingJk, FOLLOW_TIMEOUT_MS } from '../src/apply/indeed-follow.js';

const PUBLIC = async () => [{ address: '93.184.216.34', family: 4 }];
const START = 'https://www.indeed.com/applystart?jk=abc&from=vj';
const ATS = 'https://boards.greenhouse.io/acme/jobs/123?gh_src=x&utm=y';

/** A Playwright-shaped fake page plus a virtual clock; `script` is a list of [atMs, url, frame?] navigations. */
function fakePage(script, o = {}) {
  const em = new EventEmitter();
  const main = { url: () => state.url, kind: 'main' };
  const iframe = { url: () => 'https://ads.example.net/frame', kind: 'iframe' };
  const state = { url: 'about:blank', t: 0, gotos: /** @type {any[]} */ ([]) };
  const apply = () => {
    for (const s of script) {
      if (!s.done && s.at <= state.t) {
        s.done = true;
        if (s.frame === 'iframe') { em.emit('framenavigated', iframe); continue; }
        state.url = s.url;
        em.emit('framenavigated', main);
      }
    }
  };
  const page = Object.assign(em, {
    mainFrame: () => main,
    url: () => state.url,
    async goto(/** @type {string} */ url, /** @type {any} */ opts) {
      state.gotos.push({ url, opts });
      if (o.gotoThrows) { apply(); throw new Error('net::ERR_ABORTED'); }
      apply();
    },
    off: (/** @type {string} */ ev, /** @type {any} */ fn) => em.removeListener(ev, fn),
  });
  const clock = { now: () => state.t, sleep: async (/** @type {number} */ ms) => { state.t += ms; apply(); } };
  return { page, state, clock, em };
}

describe('gotoRawOnPage', () => {
  test('follows redirect hops to rest, keeps the query, records main-frame hops only, removes its listener', async () => {
    const script = [
      { at: 0, url: 'https://click2apply.net/r/abc' },
      { at: 300, frame: 'iframe' },
      { at: 600, url: ATS },
    ];
    const { page, state, clock, em } = fakePage(script);
    const r = await gotoRawOnPage(page, START, 15000, { ...clock, stableMs: 1000, pollMs: 250 });
    assert.equal(r.finalUrl, ATS);
    assert.deepEqual(r.hops, ['https://click2apply.net/r/abc', ATS]);
    assert.equal(em.listenerCount('framenavigated'), 0);
    assert.deepEqual(state.gotos[0], { url: START, opts: { waitUntil: 'domcontentloaded', timeout: 15000 } });
    assert.ok(state.t >= 600 + 1000, 'waited until the URL was unchanged for 1 s');
  });

  test('a goto that throws (a JS redirect superseded it) does not end the wait', async () => {
    const { page, clock } = fakePage([{ at: 0, url: 'https://click2apply.net/r/abc' }, { at: 400, url: ATS }], { gotoThrows: true });
    const r = await gotoRawOnPage(page, START, 15000, { ...clock, stableMs: 1000, pollMs: 250 });
    assert.equal(r.finalUrl, ATS);
  });

  test('never waits past timeoutMs, even while the URL keeps changing', async () => {
    const script = [];
    for (let i = 0; i < 400; i++) script.push({ at: i * 100, url: `https://hop.example.com/${i}` });
    const { page, state, clock, em } = fakePage(script);
    const r = await gotoRawOnPage(page, START, 5000, { ...clock, stableMs: 1000, pollMs: 250 });
    assert.ok(state.t <= 5250, `stopped at the deadline (t=${state.t})`);
    assert.match(r.finalUrl, /^https:\/\/hop\.example\.com\//);
    assert.equal(em.listenerCount('framenavigated'), 0);
  });

  test('the listener is removed when goto throws and no hop happened', async () => {
    const { page, clock, em } = fakePage([], { gotoThrows: true });
    const r = await gotoRawOnPage(page, START, 3000, { ...clock, stableMs: 1000, pollMs: 250 });
    assert.equal(r.finalUrl, 'about:blank');
    assert.equal(em.listenerCount('framenavigated'), 0);
  });

  test('adaptPlaywrightPage exposes gotoRaw on the probe page', async () => {
    const { page } = fakePage([{ at: 0, url: ATS }]);
    const adapted = adaptPlaywrightPage(Object.assign(page, { context: () => ({ pages: () => [] }) }));
    assert.equal(typeof adapted.page.gotoRaw, 'function');
  });
});

describe('isIndeedApplyStartUrl / acceptFollowedUrl', () => {
  test('applystart shape is exact: https, www.indeed.com, no credentials or port, path exactly /applystart', () => {
    assert.equal(isIndeedApplyStartUrl(START), true);
    for (const bad of [
      'http://www.indeed.com/applystart', 'https://indeed.com/applystart', 'https://www.indeed.com/applystart/x', 'https://www.indeed.com/applystartx',
      'https://u:p@www.indeed.com/applystart', 'https://www.indeed.com:444/applystart', 'https://evil.example/applystart', 'nope', '', null, undefined,
    ]) assert.equal(isIndeedApplyStartUrl(bad), false, String(bad));
  });

  test('an employer https page passes with its query untouched', async () => {
    assert.deepEqual(await acceptFollowedUrl(ATS, { lookup: PUBLIC }), { ok: true, url: ATS });
  });

  test('refusals: indeed hosts, click2apply.net (an unfinished follow), http, credentials, port, ip literal, localhost, junk', async () => {
    /** @type {Array<[unknown, string]>} */
    const cases = [
      ['https://www.indeed.com/applystart?x=1', 'still_indeed'],
      ['https://apply.indeed.com/x', 'still_indeed'],
      ['https://indeed.com/x', 'still_indeed'],
      ['https://click2apply.net/r/abc', 'still_redirector'],
      ['https://www.click2apply.net/r/abc', 'still_redirector'],
      ['http://boards.greenhouse.io/acme/jobs/1', 'scheme_not_https'],
      ['https://user:pw@boards.greenhouse.io/x', 'credentials_in_url'],
      ['https://boards.greenhouse.io:8443/x', 'nonstandard_port'],
      ['https://10.0.0.5/x', 'host_ip_literal'],
      ['https://localhost/x', 'host_localhost'],
      ['about:blank', 'scheme_not_https'],
      ['not a url', 'invalid_url'],
      ['', 'no_url'],
      [null, 'no_url'],
    ];
    for (const [input, reason] of cases) {
      const r = await acceptFollowedUrl(input, { lookup: PUBLIC });
      assert.deepEqual(r, { ok: false, reason }, String(input));
    }
  });

  test('a host resolving to a private address, an empty answer, or a DNS failure is refused', async () => {
    assert.deepEqual(await acceptFollowedUrl('https://internal.example.com/x', { lookup: async () => [{ address: '10.1.2.3', family: 4 }] }), { ok: false, reason: 'address_private' });
    assert.equal((await acceptFollowedUrl('https://internal.example.com/x', { lookup: async () => [] })).ok, false);
    assert.equal((await acceptFollowedUrl('https://internal.example.com/x', { lookup: async () => { throw new Error('nxdomain'); } })).ok, false);
  });
});

/** A fake prepare-phase browser: capFor('indeed') returns a read-only fake capability on the same page. */
function fakeBrowser(o = {}) {
  /** @type {string[]} */
  const calls = [];
  const cap = {
    async goto(/** @type {string} */ u) { calls.push(`goto:${u}`); if (o.gotoThrows) throw new Error('refused'); return { status: 200, url: u, cfMitigated: null }; },
    async readJson(/** @type {string} */ name) {
      calls.push(`read:${name}`);
      if (name === 'indeedChallengeProbe') return o.challenge ? { challengeCloudflare: true, bodyText: 'x' } : { bodyText: 'A normal job page. '.repeat(10) };
      if (name === 'indeedApplyState') { if (o.stateThrows) throw new Error('boom'); return o.state ?? null; }
      throw new Error(`unexpected ${name}`);
    },
  };
  const gotoRawCalls = /** @type {any[]} */ ([]);
  const browser = {
    capFor: (/** @type {string} */ source) => { calls.push(`capFor:${source}`); return cap; },
    probeSession: o.noRaw ? { page: {} } : { page: { gotoRaw: async (/** @type {string} */ u, /** @type {number} */ t) => { gotoRawCalls.push({ u, t }); if (o.rawThrows) throw new Error('x'); return { finalUrl: o.finalUrl ?? ATS, hops: [] }; } } },
  };
  return { browser, calls, gotoRawCalls };
}
const VIEW = 'https://www.indeed.com/viewjob?jk=abc';
const sleep = async () => {};

describe('followIndeedListing', () => {
  test('every row starts with capFor(indeed).goto of the viewjob page; company_site is followed once with the 15 s bound and returns the final URL intact', async () => {
    const { browser, calls, gotoRawCalls } = fakeBrowser({ state: { kind: 'company_site', applyStartUrl: START, href: null, easyApplyOnly: false } });
    const r = await followIndeedListing(browser, VIEW, { sleep, lookup: PUBLIC });
    assert.deepEqual(r, { outcome: 'external', url: ATS });
    assert.deepEqual(calls.slice(0, 2), ['capFor:indeed', `goto:${VIEW}`]);
    assert.deepEqual(gotoRawCalls, [{ u: START, t: FOLLOW_TIMEOUT_MS }]);
    assert.equal(FOLLOW_TIMEOUT_MS, 15000);
  });

  test('indeed_apply -> easy_only, with no raw navigation', async () => {
    const { browser, gotoRawCalls } = fakeBrowser({ state: { kind: 'indeed_apply', applyStartUrl: null, href: null, easyApplyOnly: true } });
    assert.deepEqual(await followIndeedListing(browser, VIEW, { sleep }), { outcome: 'easy_only' });
    assert.equal(gotoRawCalls.length, 0);
  });

  test('external with an acceptable href returns it as is (query intact) with no raw navigation', async () => {
    const { browser, gotoRawCalls } = fakeBrowser({ state: { kind: 'external', applyStartUrl: null, href: ATS, easyApplyOnly: false } });
    assert.deepEqual(await followIndeedListing(browser, VIEW, { sleep, lookup: PUBLIC }), { outcome: 'external', url: ATS });
    assert.equal(gotoRawCalls.length, 0);
  });

  test('external with an indeed, redirector, private-host, non-https, or missing href is refused with the acceptance reason', async () => {
    for (const [href, reason] of /** @type {Array<[any, string]>} */ ([
      ['https://www.indeed.com/rc/clk?jk=1', 'still_indeed'],
      ['https://click2apply.net/r/x', 'still_redirector'],
      ['https://10.0.0.9/x', 'host_ip_literal'],
      ['http://boards.greenhouse.io/acme/jobs/1', 'scheme_not_https'],
      [null, 'no_url'],
    ])) {
      const { browser, gotoRawCalls } = fakeBrowser({ state: { kind: 'external', applyStartUrl: null, href, easyApplyOnly: false } });
      assert.deepEqual(await followIndeedListing(browser, VIEW, { sleep, lookup: PUBLIC }), { outcome: 'none', reason }, String(href));
      assert.equal(gotoRawCalls.length, 0);
    }
  });

  test('unknown, a missing or unreadable state: nothing easy-only, no raw navigation', async () => {
    for (const o of [
      { state: { kind: 'unknown', applyStartUrl: null, href: null, easyApplyOnly: false } },
      { state: null },
      { stateThrows: true },
      { state: { kind: 'weird' } },
    ]) {
      const { browser, gotoRawCalls } = fakeBrowser(o);
      const r = await followIndeedListing(browser, VIEW, { sleep });
      assert.equal(r.outcome, 'none');
      assert.equal(gotoRawCalls.length, 0);
    }
  });

  test('a challenge on the viewjob page returns challenge and reads no apply state', async () => {
    const { browser, calls, gotoRawCalls } = fakeBrowser({ challenge: true, state: { kind: 'company_site', applyStartUrl: START } });
    assert.deepEqual(await followIndeedListing(browser, VIEW, { sleep }), { outcome: 'challenge' });
    assert.ok(!calls.includes('read:indeedApplyState'));
    assert.equal(gotoRawCalls.length, 0);
  });

  test('company_site whose applyStartUrl is missing or not the exact applystart shape is never navigated', async () => {
    for (const applyStartUrl of [null, 'https://evil.example/applystart', 'https://www.indeed.com/jobs']) {
      const { browser, gotoRawCalls } = fakeBrowser({ state: { kind: 'company_site', applyStartUrl } });
      assert.equal((await followIndeedListing(browser, VIEW, { sleep })).outcome, 'none');
      assert.equal(gotoRawCalls.length, 0);
    }
  });

  test('a followed URL that is still Indeed or click2apply, private, or a failed follow records none with the reason', async () => {
    const state = { kind: 'company_site', applyStartUrl: START };
    for (const [o, reason] of /** @type {Array<[any, string]>} */ ([
      [{ finalUrl: 'https://click2apply.net/r/x' }, 'still_redirector'],
      [{ finalUrl: 'https://www.indeed.com/applystart?jk=1' }, 'still_indeed'],
      [{ finalUrl: 'https://10.0.0.9/x' }, 'host_ip_literal'],
      [{ rawThrows: true }, 'follow_failed'],
      [{ noRaw: true }, 'no_raw_goto'],
    ])) {
      const { browser } = fakeBrowser({ state, ...o });
      assert.deepEqual(await followIndeedListing(browser, VIEW, { sleep, lookup: PUBLIC }), { outcome: 'none', reason });
    }
  });

  test('a failed viewjob load throws (the caller records no attempt)', async () => {
    const { browser } = fakeBrowser({ gotoThrows: true });
    await assert.rejects(followIndeedListing(browser, VIEW, { sleep }), /refused/);
  });

  test('a browser with no capFor throws', async () => {
    await assert.rejects(followIndeedListing({ probeSession: {} }, VIEW, { sleep }), /no indeed capability/);
  });
});

describe('indeedListingJk and the listing jk handed to the page extractor', () => {
  /** @param {any} state */
  const recorder = (state) => {
    /** @type {any[]} */
    const args = [];
    const cap = {
      async goto() { return { status: 200, url: VIEW, cfMitigated: null }; },
      async readJson(/** @type {string} */ name, /** @type {any} */ arg) {
        if (name === 'indeedChallengeProbe') return { bodyText: 'A normal job page. '.repeat(10) };
        if (name === 'indeedApplyState') { args.push(arg); return state; }
        throw new Error(`unexpected ${name}`);
      },
    };
    return { args, browser: { capFor: () => cap, probeSession: { page: {} } } };
  };
  test('jk comes from url, then url_normalized, then external_id (a prefix is stripped); trimmed, none gives null', () => {
    assert.equal(indeedListingJk({ url: 'https://www.indeed.com/viewjob?jk=AbC1', url_normalized: 'https://www.indeed.com/viewjob?jk=zzz', external_id: 'q' }), 'AbC1');
    assert.equal(indeedListingJk({ url: 'https://www.indeed.com/jobs', url_normalized: 'https://www.indeed.com/viewjob?jk=nn2', external_id: 'q' }), 'nn2');
    assert.equal(indeedListingJk({ url: null, url_normalized: null, external_id: 'indeed:ee3 ' }), 'ee3');
    assert.equal(indeedListingJk({ url: null, url_normalized: null, external_id: null }), null);
    assert.equal(indeedListingJk(null), null);
  });
  test('followIndeedListing passes the listing jk as the extractor argument', async () => {
    const { args, browser } = recorder({ kind: 'unknown', applyStartUrl: null, href: null, easyApplyOnly: false });
    await followIndeedListing(browser, VIEW, { sleep, listing: { url: VIEW, url_normalized: null, external_id: null } });
    assert.deepEqual(args, ['abc']);
  });
  test('with no listing the jk is read from the viewjob url; with none at all the argument is null', async () => {
    const a = recorder({ kind: 'unknown' });
    await followIndeedListing(a.browser, VIEW, { sleep });
    assert.deepEqual(a.args, ['abc']);
    const b = recorder({ kind: 'unknown' });
    await followIndeedListing(b.browser, 'https://www.indeed.com/viewjob', { sleep });
    assert.deepEqual(b.args, [null]);
  });
  test('an expired state returns { outcome: expired } with no raw navigation', async () => {
    const { browser } = recorder({ kind: 'expired', applyStartUrl: null, href: null, easyApplyOnly: false });
    assert.deepEqual(await followIndeedListing(browser, VIEW, { sleep }), { outcome: 'expired' });
  });
  test('onKind is told the classified kind', async () => {
    /** @type {string[]} */
    const kinds = [];
    const { browser } = recorder({ kind: 'expired' });
    await followIndeedListing(browser, VIEW, { sleep, onKind: (/** @type {string} */ k) => kinds.push(k) });
    assert.deepEqual(kinds, ['expired']);
  });
});
