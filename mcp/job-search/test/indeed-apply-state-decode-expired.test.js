// @ts-check
/**
 * indeedApplyState decode and expired detection. The extractor runs in the page, so it runs here against a
 * document and location stub built from cheerio fixtures. Fixtures use the REAL escaped shape of Indeed's
 * script JSON (/ for slashes, & for ampersands).
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { indeedApplyState } from '../src/browser/extractors.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'indeed-apply');
const BASE = 'https://www.indeed.com/viewjob?jk=abc123';
const g = /** @type {any} */ (globalThis);
const savedDocument = g.document;
const savedLocation = g.location;
afterEach(() => { g.document = savedDocument; g.location = savedLocation; });

/** @param {string} html @param {string} [search] */
function installHtml(html, search = '?jk=abc123') {
  const $ = cheerio.load(html);
  const wrap = (/** @type {any} */ el) => (el.length ? {
    href: (() => { const h = el.attr('href'); if (h === undefined) return ''; try { return new URL(h, BASE).href; } catch { return h; } })(),
    getAttribute: (/** @type {string} */ n) => el.attr(n) ?? null,
    textContent: el.text(),
  } : null);
  g.document = {
    querySelectorAll: (/** @type {string} */ sel) => (sel === 'script' ? $('script').toArray().map((s) => ({ textContent: $(s).html() })) : []),
    querySelector: (/** @type {string} */ sel) => wrap($(sel).first()),
  };
  g.location = { search, href: `https://www.indeed.com/viewjob${search}` };
}
/** @param {string} name */
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
/** @param {string} scriptText @param {string} [body] */
const page = (scriptText, body = '') => `<html><head><script>${scriptText}</script></head><body>${body}</body></html>`;
const EXPIRED_BODY = '<div data-testid="desktop-job-header"><div data-testid="alert"><h2>This job has expired on Indeed</h2></div></div>';
const EXPIRED_JS = 'var d = {"isJobExpired":true};';

describe('indeedApplyState: script-JSON string values are decoded with JSON.parse', () => {
  test('the real escaped shape (\\u002F, \\u0026) parses to the applystart URL', () => {
    installHtml(fixture('company-site-real.html'));
    assert.deepEqual(indeedApplyState('abc123'), {
      kind: 'company_site', applyStartUrl: 'https://www.indeed.com/applystart?jk=abc123&from=vj&tk=1abc', href: null, easyApplyOnly: false,
    });
  });
  test('the listing jk is compared after trim and lowercase', () => {
    installHtml(fixture('company-site-real.html'));
    assert.equal(indeedApplyState('  ABC123 ').applyStartUrl, 'https://www.indeed.com/applystart?jk=abc123&from=vj&tk=1abc');
  });
  test('a jk mismatch gives a null URL (the kind stays company_site)', () => {
    installHtml(fixture('company-site-real.html'));
    const r = indeedApplyState('zzz999');
    assert.equal(r.applyStartUrl, null);
    assert.equal(r.kind, 'company_site');
  });
  test('a missing or blank listing jk gives a null URL', () => {
    installHtml(fixture('company-site-real.html'));
    assert.equal(indeedApplyState().applyStartUrl, null);
    assert.equal(indeedApplyState('   ').applyStartUrl, null);
    assert.equal(indeedApplyState(null).applyStartUrl, null);
  });
  test('an escaped quote inside the literal parses (JSON.parse, not ad-hoc replacement)', () => {
    installHtml(page('var d = {"applyStartTrackingHref":"https:\\u002F\\u002Fwww.indeed.com\\u002Fapplystart?jk=abc123\\u0026q=\\"x\\""};'));
    assert.equal(indeedApplyState('abc123').applyStartUrl, 'https://www.indeed.com/applystart?jk=abc123&q=%22x%22');
  });
  test('a literal over 4000 characters is skipped; a later valid occurrence still wins', () => {
    const long = `https:\\u002F\\u002Fwww.indeed.com\\u002Fapplystart?jk=abc123&pad=${'a'.repeat(4100)}`;
    installHtml(page(`var a = {"applyStartTrackingHref":"${long}"}; var b = {"applyStartTrackingHref":"https:\\u002F\\u002Fwww.indeed.com\\u002Fapplystart?jk=abc123&ok=1"};`));
    assert.equal(indeedApplyState('abc123').applyStartUrl, 'https://www.indeed.com/applystart?jk=abc123&ok=1');
    installHtml(page(`var a = {"applyStartTrackingHref":"${long}"};`));
    const r = indeedApplyState('abc123');
    assert.equal(r.kind, 'unknown');
    assert.equal(r.applyStartUrl, null);
  });
  test('the first occurrence whose host, path and jk all match is used; an unparseable one is skipped', () => {
    installHtml(page('var a = {"applyStartTrackingHref":"https:\\u002F\\u002Fevil.example\\u002Fapplystart?jk=abc123"}; var b = {"applyStartTrackingHref":"bad\\qescape"}; var c = {"applyStartTrackingHref":"https:\\u002F\\u002Fwww.indeed.com\\u002Fapplystart?jk=other"}; var d = {"applyStartTrackingHref":"https:\\u002F\\u002Fwww.indeed.com\\u002Fapplystart?jk=abc123&n=4"};'));
    assert.equal(indeedApplyState('abc123').applyStartUrl, 'https://www.indeed.com/applystart?jk=abc123&n=4');
  });
  test('the anchor alone is company_site with a null URL', () => {
    installHtml(fixture('company-site-anchor-only.html'));
    assert.deepEqual(indeedApplyState('def456'), { kind: 'company_site', applyStartUrl: null, href: null, easyApplyOnly: false });
  });
  test('indeedApplyBaseUrl with the real escaped shape is indeed_apply', () => {
    installHtml(page('var d = {"indeedApplyBaseUrl":"https:\\u002F\\u002Fapply.indeed.com\\u002Fx"};'));
    assert.equal(indeedApplyState('abc123').kind, 'indeed_apply');
  });
});

describe('indeedApplyState: expired needs all four parts', () => {
  test('all parts present: kind expired, nothing easy-only', () => {
    installHtml(fixture('expired.html'));
    assert.deepEqual(indeedApplyState('abc123'), { kind: 'expired', applyStartUrl: null, href: null, easyApplyOnly: false });
  });
  test('page jk from vjk only still matches', () => {
    installHtml(fixture('expired.html'), '?vjk=abc123');
    assert.equal(indeedApplyState('abc123').kind, 'expired');
  });
  test('missing the alert text "has expired": not expired', () => {
    installHtml(page(EXPIRED_JS, '<div data-testid="desktop-job-header"><div data-testid="alert"><h2>Be careful of scams</h2></div></div>'));
    assert.equal(indeedApplyState('abc123').kind, 'unknown');
  });
  test('the alert outside desktop-job-header: not expired', () => {
    installHtml(page(EXPIRED_JS, '<div data-testid="desktop-job-header"></div><div data-testid="alert"><h2>This job has expired on Indeed</h2></div>'));
    assert.equal(indeedApplyState('abc123').kind, 'unknown');
  });
  test('script text without isJobExpired true: not expired', () => {
    installHtml(page('var d = {"isJobExpired":false};', EXPIRED_BODY));
    assert.equal(indeedApplyState('abc123').kind, 'unknown');
    installHtml(page('var d = {};', EXPIRED_BODY));
    assert.equal(indeedApplyState('abc123').kind, 'unknown');
  });
  test('a viewjob-apply anchor present: not expired', () => {
    installHtml(page(EXPIRED_JS, `${EXPIRED_BODY}<a data-testid="viewjob-apply" href="https://www.indeed.com/applystart?jk=abc123">Apply</a>`));
    assert.notEqual(indeedApplyState('abc123').kind, 'expired');
  });
  test('a live page carrying another job\'s isJobExpired true: not expired', () => {
    installHtml(page('var d = {"similarJob":{"isJobExpired":true},"applyStartTrackingHref":"https:\\u002F\\u002Fwww.indeed.com\\u002Fapplystart?jk=abc123"};', '<div data-testid="desktop-job-header"><h1>Live</h1></div><a data-testid="viewjob-apply" href="https://www.indeed.com/applystart?jk=abc123">Apply</a>'));
    const r = indeedApplyState('abc123');
    assert.equal(r.kind, 'company_site');
    assert.equal(r.applyStartUrl, 'https://www.indeed.com/applystart?jk=abc123');
  });
  test('page jk different from the listing jk: not expired', () => {
    installHtml(fixture('expired.html'), '?jk=other');
    assert.equal(indeedApplyState('abc123').kind, 'unknown');
  });
  test('listing jk absent or blank: not expired', () => {
    installHtml(fixture('expired.html'));
    assert.equal(indeedApplyState().kind, 'unknown');
    assert.equal(indeedApplyState('').kind, 'unknown');
  });
  test('page jk absent: not expired', () => {
    installHtml(fixture('expired.html'), '');
    assert.equal(indeedApplyState('abc123').kind, 'unknown');
  });
  test('no location at all: not expired, never throws', () => {
    installHtml(fixture('expired.html'));
    g.location = undefined;
    assert.equal(indeedApplyState('abc123').kind, 'unknown');
  });
});
