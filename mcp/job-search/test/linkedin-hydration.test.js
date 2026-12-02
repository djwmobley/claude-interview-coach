// @ts-check
/**
 * LinkedIn guest list path: the adapter's reload / wall flow. No real browser is started.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { linkedin } from '../src/adapters/linkedin.js';
import { classifyPage } from '../src/browser/wall.js';
import { makeReloadReserver } from '../src/core/scan-run.js';
import { testConfig } from './helpers/scan-fixtures.js';

// ---------------------------------------------------------------------------------------------------------
// The adapter: parse, reload once, wall.
// ---------------------------------------------------------------------------------------------------------

const profileOf = (/** @type {string[]} */ kws) => /** @type {any} */ ({
  name: 't', keywords: kws, phrases: [], exclude_terms: [], locations: ['Houston, TX'], remote: 'any', posted_within_days: 7, max_pages: 3, sources: [],
});
let idc = 7100000000;
const ids = (/** @type {number} */ n) => Array.from({ length: n }, () => String(idc++));

const GUEST_PATH = '/jobs-guest/jobs/api/seeMoreJobPostings/search';
const guestCard = (/** @type {string} */ id) => ({
  href: `https://www.linkedin.com/jobs/view/cto-at-acme-${id}?position=1`, urn: `urn:li:jobPosting:${id}`, title: 'CTO ' + id, company: 'Acme', location: 'Houston, TX', datetime: '2026-10-07',
});

/**
 * A scripted guest page per goto: `ids` are the cards it carries; `renderAfterReload` true shows nothing until
 * a reload. The guest endpoint is a static fragment, so the cap never scrolls: it throws here.
 * @param {Array<{ ids?: string[], li?: number, renderAfterReload?: boolean, finalPath?: string, status?: number, markers?: any }>} pages
 * @param {{ reserveReload?: () => boolean }} [o]
 */
function harness(pages, o = {}) {
  const st = { gotos: 0, reloads: 0, snapshots: /** @type {any[]} */ ([]), logs: /** @type {any[]} */ ([]) };
  /** @type {any} */
  let cur = {};
  let shown = true;
  const nav = () => ({ status: cur.status ?? 200, url: `https://www.linkedin.com${cur.finalPath ?? GUEST_PATH}`, cfMitigated: null });
  const cap = {
    source: 'linkedin',
    signal: new AbortController().signal,
    async goto() { cur = pages[st.gotos] ?? {}; st.gotos++; shown = !cur.renderAfterReload; return nav(); },
    async reload() { st.reloads++; shown = true; return nav(); },
    async scrollToBottom() { throw new Error('guest pages must never scroll'); },
    async readHtml() { return '<html><body>page</body></html>'; },
    async readJson(/** @type {string} */ name) {
      if (name === 'linkedinGuestCards') {
        const cards = shown ? (cur.ids ?? []).map(guestCard) : [];
        return { cards, liCount: shown ? (cur.li ?? cards.length) : 0 };
      }
      if (name === 'wallMarkers') return { challengeCloudflare: false, challengeForm: false, recaptcha: false, guestInterstitial: false, loginForm: false, ...(cur.markers ?? {}) };
      throw new Error('unexpected extractor ' + name);
    },
  };
  const ctx = /** @type {any} */ ({
    signal: cap.signal, now: new Date('2026-10-24T12:00:00Z'), windowStart: null, maxPages: 3,
    async reservePage() {},
    reserveReload: o.reserveReload ?? (() => true),
    capFor: async () => cap,
    config: testConfig(),
    log(/** @type {any} */ f) { st.logs.push(f); },
    async saveSnapshot(/** @type {string} */ html, /** @type {any} */ meta) { st.snapshots.push(meta); return `/var/logs/linkedin-snapshots/9-abc-p${meta.pageIndex}.html`; },
  });
  return { ctx, st };
}

async function run(/** @type {any} */ ctx, /** @type {string[]} */ kws) {
  const out = { listings: /** @type {any[]} */ ([]), batches: /** @type {any[]} */ ([]), walls: /** @type {any[]} */ ([]), warnings: /** @type {any[]} */ ([]) };
  const gen = linkedin.search(profileOf(kws), ctx);
  /** @type {any} */
  let directive;
  for (;;) {
    const s = await gen.next(directive);
    if (s.done) break;
    directive = undefined;
    const ev = /** @type {any} */ (s.value);
    if (ev.kind === 'listing') out.listings.push(ev);
    else if (ev.kind === 'batch') out.batches.push(ev);
    else if (ev.kind === 'wall') {
      out.walls.push(ev);
      directive = { stopQuery: true };
    } else if (ev.kind === 'warning') out.warnings.push(ev);
  }
  return out;
}

describe('linkedin adapter (guest): one reload, one wall', () => {
  test('cards on the fragment are parsed: one navigation, no reload, no wall, no scroll', async () => {
    const h = harness([{ ids: ids(6) }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(r.listings.length, 6);
    assert.equal(r.walls.length, 0);
    assert.equal(h.st.gotos, 2, 'page 2 is fetched because page 1 had li; it is empty and ends the query');
    assert.equal(h.st.reloads, 0);
  });
  test('a page 1 with no li yields exactly ONE wall after exactly one reload, with a snapshot basename and the reason', async () => {
    const h = harness([{ ids: [], renderAfterReload: false }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(h.st.reloads, 1);
    assert.equal(h.st.gotos, 1);
    assert.equal(r.walls.length, 1);
    const w = r.walls[0];
    assert.equal(w.wallKind, 'unknown');
    assert.match(w.detail, /after one reload/);
    assert.equal(w.snapshot, '9-abc-p1.html', 'basename only');
    assert.equal(h.st.snapshots.length, 1, 'one snapshot for the final page, not one per look');
    assert.equal(classifyPage(w.signals).stopSource, true);
  });
  test('cards present but every id fails the id rule: still a wall, with its own reason, and the log reports raw count and rejects', async () => {
    const h = harness([{ ids: ['123', '456', '789'] }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(r.listings.length, 0);
    assert.equal(r.walls.length, 1);
    assert.match(r.walls[0].detail, /^cards present but unparseable \(3 rejected by mapCard\)/);
    const log = h.st.logs.filter((l) => l.evt === 'linkedin_page').at(-1);
    assert.equal(log.deduped_cards, 3);
    assert.equal(log.mapcard_rejects, 3);
  });
  test('a page that shows cards only after the reload is parsed with no wall', async () => {
    const h = harness([{ ids: ids(6), renderAfterReload: true }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(h.st.reloads, 1);
    assert.equal(r.walls.length, 0);
    assert.equal(r.listings.length, 6);
  });
  test('the per-run reload cap: with the real LinkedIn reserver, 5 empty page-1s reload 3 times; the last 2 say reload cap reached', async () => {
    const h = harness(Array.from({ length: 5 }, () => ({ ids: [] })), { reserveReload: makeReloadReserver('linkedin') });
    const r = await run(h.ctx, ['a', 'b', 'c', 'd', 'e']);
    assert.equal(h.st.reloads, 3);
    assert.deepEqual(r.walls.map((w) => w.wallKind), ['unknown', 'unknown', 'unknown', 'unknown', 'unknown']);
    assert.match(r.walls[4].detail, /reload cap reached/);
  });
  test('makeReloadReserver: 3 for linkedin, then false; other sources never reload', () => {
    const li = makeReloadReserver('linkedin');
    assert.deepEqual([li(), li(), li(), li(), li()], [true, true, true, false, false]);
    assert.equal(makeReloadReserver('indeed')(), false);
    assert.equal(makeReloadReserver('linkedin')(), true, 'each run gets a fresh reserver');
  });
  test('login is decided from the path with no reload', async () => {
    const h = harness([{ ids: [], finalPath: '/authwall' }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(h.st.reloads, 0);
    assert.equal(r.walls[0].wallKind, 'login');
  });
  test('an inline login form is a login wall with no reload', async () => {
    const h = harness([{ ids: [], markers: { loginForm: true } }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(h.st.reloads, 0);
    assert.equal(r.walls[0].wallKind, 'login');
  });
  test('HTTP 429 is throttle_or_block and never reloaded', async () => {
    const h = harness([{ ids: [], status: 429 }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(h.st.reloads, 0);
    assert.equal(r.walls[0].wallKind, 'throttle_or_block');
  });
  test('a guest interstitial over cards is login and yields no listings', async () => {
    const h = harness([{ ids: ids(5), markers: { guestInterstitial: true } }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(r.walls[0].wallKind, 'login');
    assert.equal(r.listings.length, 0);
  });
  test('an end of results after a parsed page 1 is quiet: no wall, no reload', async () => {
    const h = harness([{ ids: ids(10) }, { ids: [] }]);
    const r = await run(h.ctx, ['CTO']);
    assert.equal(r.walls.length, 0);
    assert.equal(h.st.reloads, 0);
  });
  test('a cap without reload (older fakes) still classifies: an empty page 1 is a single unknown wall', async () => {
    const h = harness([{ ids: [] }]);
    const origRead = h.ctx.capFor;
    h.ctx.capFor = async () => {
      const cap = /** @type {any} */ (await origRead());
      const { reload, ...rest } = cap;
      return rest;
    };
    const r = await run(h.ctx, ['CTO']);
    assert.equal(r.walls.length, 1);
    assert.equal(r.walls[0].wallKind, 'unknown');
  });
});
