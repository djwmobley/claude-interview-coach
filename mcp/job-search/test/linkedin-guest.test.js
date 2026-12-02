// @ts-check
/**
 * LinkedIn guest search endpoint: URL builder, URL-guard patterns, the linkedinGuestCards extractor over a
 * captured fragment, the guest classification, id parity with the Gmail alert path. No network, no browser.
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { listUrl, mapCard, linkedin } from '../src/adapters/linkedin.js';
import { classifyLinkedInPage, LIST_CLASSES } from '../src/core/linkedin-listclass.js';
import { EXTRACTORS } from '../src/browser/extractors.js';
import { classifyUrl, registryFrom } from '../src/core/urlguard.js';
import { normalizeListing, linkedinViewId } from '../src/core/normalize.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FRAGMENT = fs.readFileSync(path.join(HERE, 'fixtures', 'linkedin', 'guest-search-page.html'), 'utf8');

/** @param {string} html */
function installDom(html) {
  const $ = cheerio.load(html);
  /** @param {any} el */
  const wrap = (el) => (el ? {
    getAttribute: (/** @type {string} */ n) => (el.attribs && n in el.attribs ? el.attribs[n] : null),
    get textContent() { return $(el).text(); },
    querySelector: (/** @type {string} */ s) => wrap($(el).find(s).get(0)),
  } : null);
  const bodyText = $('body').text();
  /** @type {any} */ (globalThis).document = {
    querySelector: (/** @type {string} */ s) => wrap($(s).get(0)),
    querySelectorAll: (/** @type {string} */ s) => $(s).toArray().map(wrap),
    body: { innerText: bodyText, textContent: bodyText },
    title: $('title').text(),
  };
  /** @type {any} */ (globalThis).location = { href: 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search?keywords=CTO' };
}
afterEach(() => {
  delete (/** @type {any} */ (globalThis)).document;
  delete (/** @type {any} */ (globalThis)).location;
});

describe('guest list URL', () => {
  test('keywords, location, f_TPR, start; no sortBy; no trailing slash on the path', () => {
    const u = new URL(listUrl('CTO', 'Houston, TX', 7, 0, 'any'));
    assert.equal(u.origin + u.pathname, 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search');
    assert.equal(u.searchParams.get('keywords'), 'CTO');
    assert.equal(u.searchParams.get('location'), 'Houston, TX');
    assert.equal(u.searchParams.get('f_TPR'), 'r604800');
    assert.equal(u.searchParams.get('start'), '0');
    assert.equal(u.searchParams.has('sortBy'), false);
    assert.equal(u.searchParams.has('f_WT'), false);
  });
  test('f_WT only when remote is set; start is the offset passed in', () => {
    assert.equal(new URL(listUrl('CTO', 'Houston, TX', 7, 17, 'remote')).searchParams.get('f_WT'), '2');
    assert.equal(new URL(listUrl('CTO', 'Houston, TX', 7, 17, 'hybrid')).searchParams.get('f_WT'), '3');
    assert.equal(new URL(listUrl('CTO', 'Houston, TX', 7, 17, 'onsite')).searchParams.get('f_WT'), '1');
    assert.equal(new URL(listUrl('CTO', 'Houston, TX', 7, 17, 'remote')).searchParams.get('start'), '17');
  });
  test('an empty location is omitted; days clamp to 1..30', () => {
    assert.equal(new URL(listUrl('CTO', '', 7, 0)).searchParams.has('location'), false);
    assert.equal(new URL(listUrl('CTO', 'X', 99, 0)).searchParams.get('f_TPR'), 'r2592000');
  });
  test('the adapter is not date ordered', () => {
    assert.equal(linkedin.dateOrdered, false);
  });
});

describe('guest URL guard patterns', () => {
  const reg = registryFrom([{ source: 'linkedin', domains: [...linkedin.domains], pathPatterns: [...linkedin.pathPatterns] }]);
  const G = 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/search';
  test('the list URL the adapter builds is allowed', () => {
    assert.equal(classifyUrl(listUrl('CTO', 'Houston, TX', 7, 10), reg).allowed, true);
    assert.equal(classifyUrl(`${G}/?keywords=x`, reg).allowed, true);
  });
  test('an extra path segment or suffix is rejected', () => {
    for (const u of [`${G}/extra?keywords=x`, `${G}X?keywords=x`, `${G}.json`, 'https://www.linkedin.com/jobs-guest/jobs/api/seeMoreJobPostings/other?keywords=x']) {
      assert.equal(classifyUrl(u, reg).allowed, false, u);
    }
  });
  test('the retired shell search paths are no longer allowed; detail paths still are', () => {
    assert.equal(classifyUrl('https://www.linkedin.com/jobs/search/?keywords=x', reg).allowed, false);
    assert.equal(classifyUrl('https://www.linkedin.com/jobs/search-results/?keywords=x', reg).allowed, false);
    assert.equal(classifyUrl('https://www.linkedin.com/jobs/view/4012345678', reg).allowed, true);
    assert.equal(classifyUrl('https://www.linkedin.com/jobs-guest/jobs/api/jobPosting/4012345678', reg).allowed, true);
    assert.equal(classifyUrl('https://www.linkedin.com/voyager/api/jobs/jobPostings/4012345678', reg).allowed, true);
  });
});

describe('linkedinGuestCards extractor over the captured fragment', () => {
  test('is registered, returns raw href, urn, text fields, date, and the raw li count; no id parsing in page', () => {
    assert.equal(typeof EXTRACTORS.linkedinGuestCards, 'function');
    installDom(FRAGMENT);
    const r = /** @type {any} */ (EXTRACTORS.linkedinGuestCards)();
    assert.equal(r.liCount, 3);
    assert.equal(r.cards.length, 3);
    assert.deepEqual(Object.keys(r.cards[0]).sort(), ['company', 'datetime', 'href', 'location', 'title', 'urn']);
    assert.match(r.cards[0].href, /^https:\/\/www\.linkedin\.com\/jobs\/view\/chief-technology-officer-at-harbor-relief-foundation-4012345678\?/);
    assert.equal(r.cards[0].urn, 'urn:li:jobPosting:4012345678');
    assert.equal(r.cards[0].title, 'Chief Technology Officer');
    assert.equal(r.cards[0].company, 'Harbor Relief Foundation');
    assert.equal(r.cards[0].location, 'Houston, TX');
    assert.equal(r.cards[0].datetime, '2026-11-28');
    assert.equal(r.cards[2].urn, null, 'urn is null when the card has none');
  });
  test('an li with no full-link counts in liCount but yields no card', () => {
    installDom(`${FRAGMENT}<li><div>sponsored</div></li>`);
    const r = /** @type {any} */ (EXTRACTORS.linkedinGuestCards)();
    assert.equal(r.liCount, 4);
    assert.equal(r.cards.length, 3);
  });
  test('card text cannot trip the wall markers: the fragment carries no guest interstitial or login form', () => {
    installDom(FRAGMENT);
    const m = /** @type {any} */ (EXTRACTORS.wallMarkers)();
    assert.equal(m.guestInterstitial, false);
    assert.equal(m.loginForm, false);
    assert.equal(m.recaptcha, false);
  });
  test('the cards map through mapCard once an id is parsed (listing url is the canonical /jobs/view/<id>)', () => {
    const c = { id: '4012345678', title: 'Chief Technology Officer', company: 'Harbor Relief Foundation', location: 'Houston, TX', datetime: '2026-11-28' };
    const l = /** @type {any} */ (mapCard(c));
    assert.equal(l.url, 'https://www.linkedin.com/jobs/view/4012345678');
    assert.equal(l.postedAt, '2026-11-28');
  });
});

describe('classifyLinkedInPage mode guest (total)', () => {
  const base = { mode: 'guest', pageIndex: 1, page1Parsed: 0, deduped: 0, liCount: 0, status: 200, finalPath: '/jobs-guest/jobs/api/seeMoreJobPostings/search', cfMitigated: null, requested: { keywords: 'CTO', location: 'Houston, TX' }, markers: {} };
  const c = (/** @type {any} */ o) => classifyLinkedInPage(/** @type {any} */ ({ ...base, ...o }));
  test('1+ parsed cards is results', () => {
    assert.equal(c({ deduped: 1, liCount: 1 }).classification, 'results');
    assert.equal(c({ pageIndex: 3, page1Parsed: 10, deduped: 4, liCount: 4 }).classification, 'results');
  });
  test('page 2+ with 0 li, 200, no marker, after a non-empty page 1 is end_of_results', () => {
    assert.equal(c({ pageIndex: 2, page1Parsed: 10 }).classification, 'end_of_results');
    assert.equal(c({ pageIndex: 3, page1Parsed: 1 }).classification, 'end_of_results');
  });
  test('page 1 with 0 li is unknown (keeps SUSPECTED_THROTTLE and the wall path)', () => {
    assert.equal(c({}).classification, 'unknown');
    assert.equal(c({ retried: true }).classification, 'unknown', 'never unhydrated: there is no hydration in guest mode');
  });
  test('page 2 after an empty page 1, or with li present but nothing parsed, or non-200, is unknown', () => {
    assert.equal(c({ pageIndex: 2, page1Parsed: 0 }).classification, 'unknown');
    assert.equal(c({ pageIndex: 2, page1Parsed: 10, liCount: 3 }).classification, 'unknown');
    assert.equal(c({ pageIndex: 2, page1Parsed: 10, status: 204 }).classification, 'unknown');
    assert.equal(c({ pageIndex: 2, page1Parsed: 10, status: null }).classification, 'unknown');
  });
  test('wall checks come first, even over results and over an end of results', () => {
    for (const o of [{ deduped: 5, liCount: 5 }, { pageIndex: 2, page1Parsed: 10 }]) {
      assert.equal(c({ ...o, finalPath: '/authwall' }).classification, 'login');
      assert.equal(c({ ...o, finalPath: '/login' }).classification, 'login');
      assert.equal(c({ ...o, markers: { guestInterstitial: true } }).classification, 'login');
      assert.equal(c({ ...o, markers: { loginForm: true } }).classification, 'login');
      assert.equal(c({ ...o, status: 403 }).classification, 'throttle_or_block');
      assert.equal(c({ ...o, status: 429 }).classification, 'throttle_or_block');
      assert.equal(c({ ...o, cfMitigated: 'challenge' }).classification, 'throttle_or_block');
      assert.equal(c({ ...o, markers: { challengeCloudflare: true } }).classification, 'throttle_or_block');
      assert.equal(c({ ...o, markers: { challengeForm: true } }).classification, 'throttle_or_block');
      assert.equal(c({ ...o, markers: { recaptcha: true } }).classification, 'throttle_or_block');
    }
  });
  test('the guest classifier ignores the shell and the empty state entirely', () => {
    const v = c({ pageIndex: 2, page1Parsed: 10, shell: { shell: false }, emptyState: true });
    assert.equal(v.classification, 'end_of_results');
  });
  test('every input maps to one closed class', () => {
    for (const o of [{}, { deduped: 2, liCount: 2 }, { pageIndex: 2, page1Parsed: 5 }, { status: 500 }, { liCount: 4 }, { markers: null }]) {
      assert.ok(LIST_CLASSES.includes(c(o).classification), JSON.stringify(o));
    }
  });
});

describe('guest and Gmail cards of one job share a url_normalized', () => {
  test('same id, different url forms, one normalized url and external id', () => {
    const guest = /** @type {any} */ (mapCard({ id: '4012345678', title: 'Chief Technology Officer', company: 'Harbor Relief Foundation', location: 'Houston, TX', datetime: '2026-11-28' }));
    const gmailUrl = 'https://www.linkedin.com/jobs/view/chief-technology-officer-at-harbor-4012345678/?trackingId=abc&refId=def';
    const a = normalizeListing(guest);
    const b = normalizeListing({ ...guest, source: 'gmail', url: gmailUrl, externalId: null });
    assert.equal(a.url_normalized, 'https://www.linkedin.com/jobs/view/4012345678');
    assert.equal(a.url_normalized, b.url_normalized);
    assert.equal(a.external_id, b.external_id);
  });
  test('the shared id rule: slug or bare path, case-insensitive, 6+ digits, nothing else', () => {
    assert.equal(linkedinViewId('/jobs/view/4012345678'), '4012345678');
    assert.equal(linkedinViewId('/jobs/view/Chief-Technology-Officer-at-X-4012345678/'), '4012345678');
    assert.equal(linkedinViewId('/jobs/view/12345'), null);
    assert.equal(linkedinViewId('/jobs/view/abc'), null);
    assert.equal(linkedinViewId('/company/harbor-4012345678'), null);
    assert.equal(linkedinViewId('/jobs/view/4012345678/apply'), null);
  });
});
