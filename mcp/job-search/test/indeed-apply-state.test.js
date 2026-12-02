// @ts-check
/**
 * indeedApplyState (src/browser/extractors.js): TOTAL classification of an Indeed viewjob page's apply
 * affordance into company_site | indeed_apply | external | unknown, default unknown. The extractor runs in
 * the page, so here it runs against a small document stub built from per-kind HTML fixtures (cheerio).
 */
import { test, describe, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as cheerio from 'cheerio';
import { EXTRACTORS, indeedApplyState } from '../src/browser/extractors.js';

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'indeed-apply');
const BASE = 'https://www.indeed.com/viewjob?jk=1';
const g = /** @type {any} */ (globalThis);
const savedDocument = g.document;
afterEach(() => { g.document = savedDocument; });

/** @param {string} html */
function installHtml(html) {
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
}
/** @param {string} name */
const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf8');
/** @param {string} scriptText @param {string} [body] */
const page = (scriptText, body = '') => `<html><head><script>${scriptText}</script></head><body>${body}</body></html>`;

describe('indeedApplyState: one fixture per kind', () => {
  test('company_site from the script text: applyStartTrackingHref is unescaped (\\/ and \\u0026) and its query kept', () => {
    installHtml(fixture('company-site.html'));
    assert.deepEqual(indeedApplyState('abc123'), {
      kind: 'company_site', applyStartUrl: 'https://www.indeed.com/applystart?jk=abc123&from=vj&tk=1abc', href: null, easyApplyOnly: false,
    });
  });
  test('company_site from the viewjob-apply anchor alone: no tracking URL in the script, so applyStartUrl is null', () => {
    installHtml(fixture('company-site-anchor-only.html'));
    assert.deepEqual(indeedApplyState('def456'), {
      kind: 'company_site', applyStartUrl: null, href: null, easyApplyOnly: false,
    });
  });
  test('indeed_apply: indeedApplyBaseUrl on apply.indeed.com and no applyStartTrackingHref; the ONLY easyApplyOnly kind', () => {
    installHtml(fixture('indeed-apply.html'));
    assert.deepEqual(indeedApplyState(), { kind: 'indeed_apply', applyStartUrl: null, href: null, easyApplyOnly: true });
  });
  test('external: an apply anchor off indeed.com reports its href', () => {
    installHtml(fixture('external.html'));
    assert.deepEqual(indeedApplyState(), {
      kind: 'external', applyStartUrl: null, href: 'https://boards.greenhouse.io/acme/jobs/123?gh_src=x', easyApplyOnly: false,
    });
  });
  test('unknown: nothing recognizable', () => {
    installHtml(fixture('unknown.html'));
    assert.deepEqual(indeedApplyState(), { kind: 'unknown', applyStartUrl: null, href: null, easyApplyOnly: false });
  });
});

describe('indeedApplyState: the classification is total and fails to unknown', () => {
  const kindOf = (/** @type {string} */ html) => { installHtml(html); return indeedApplyState(); };

  test('applyStartTrackingHref on the wrong host, wrong path, or a plain-http scheme is not company_site', () => {
    for (const bad of [
      'https:\\/\\/evil.example.com\\/applystart?jk=1',
      'https:\\/\\/www.indeed.com\\/applystart\\/extra?jk=1',
      'https:\\/\\/www.indeed.com\\/applystartx?jk=1',
      'https:\\/\\/indeed.com\\/applystart?jk=1',
      'https:\\/\\/www.indeed.com.evil.example\\/applystart?jk=1',
      'http:\\/\\/www.indeed.com\\/applystart?jk=1',
      'https:\\/\\/www.indeed.com:8443\\/applystart?jk=1',
    ]) {
      const r = kindOf(page(`var d = {"applyStartTrackingHref":"${bad}"};`));
      assert.equal(r.kind, 'unknown', bad);
      assert.equal(r.applyStartUrl, null, bad);
    }
  });
  test('the host is compared lowercase', () => {
    installHtml(page('var d = {"applyStartTrackingHref":"https:\\/\\/WWW.Indeed.COM\\/applystart?jk=1"};'));
    const r = indeedApplyState('1');
    assert.equal(r.kind, 'company_site');
    assert.equal(r.applyStartUrl, 'https://www.indeed.com/applystart?jk=1');
  });
  test('a relative or unparseable tracking value is a parse failure, so unknown', () => {
    assert.equal(kindOf(page('var d = {"applyStartTrackingHref":"\\/applystart?jk=1"};')).kind, 'unknown');
    assert.equal(kindOf(page('var d = {"applyStartTrackingHref":"not a url"};')).kind, 'unknown');
  });
  test('indeedApplyBaseUrl alone off apply.indeed.com, or over http, is unknown', () => {
    assert.equal(kindOf(page('var d = {"indeedApplyBaseUrl":"https:\\/\\/apply.evil.example\\/x"};')).kind, 'unknown');
    assert.equal(kindOf(page('var d = {"indeedApplyBaseUrl":"https:\\/\\/apply.indeed.com.evil.example\\/x"};')).kind, 'unknown');
    assert.equal(kindOf(page('var d = {"indeedApplyBaseUrl":"http:\\/\\/apply.indeed.com\\/x"};')).kind, 'unknown');
  });
  test('indeed_apply needs NO applyStartTrackingHref key at all, valid or not', () => {
    const valid = kindOf(page('var d = {"indeedApplyBaseUrl":"https:\\/\\/apply.indeed.com\\/x","applyStartTrackingHref":"https:\\/\\/www.indeed.com\\/applystart?jk=2"};'));
    assert.equal(valid.kind, 'company_site');
    assert.equal(valid.easyApplyOnly, false);
    const invalid = kindOf(page('var d = {"indeedApplyBaseUrl":"https:\\/\\/apply.indeed.com\\/x","applyStartTrackingHref":"https:\\/\\/evil.example\\/applystart"};'));
    assert.equal(invalid.kind, 'unknown');
    assert.equal(invalid.easyApplyOnly, false);
  });
  test('the viewjob-apply anchor makes company_site even when no tracking URL is readable (applyStartUrl null)', () => {
    const r = kindOf(page('var d = {};', '<a data-testid="viewjob-apply" href="https://evil.example/applystart">Apply</a>'));
    assert.deepEqual(r, { kind: 'company_site', applyStartUrl: null, href: null, easyApplyOnly: false });
  });
  test('an external href on indeed.com or any *.indeed.com is not external; a lookalike host is', () => {
    assert.equal(kindOf(page('', '<a id="applyButton" href="https://apply.indeed.com/x">Apply</a>')).kind, 'unknown');
    assert.equal(kindOf(page('', '<a id="applyButton" href="https://indeed.com/x">Apply</a>')).kind, 'unknown');
    assert.equal(kindOf(page('', '<a id="applyButton" href="https://notindeed.com/x">Apply</a>')).kind, 'external');
    assert.equal(kindOf(page('', '<a id="applyButton" href="javascript:void(0)">Apply</a>')).kind, 'unknown');
  });
  test('an oversized script and an unterminated string value do not throw and classify unknown', () => {
    assert.equal(kindOf(page(`var d = {"applyStartTrackingHref":"${'a'.repeat(5000)}`)).kind, 'unknown');
    assert.equal(kindOf(page(`var pad = "${'x'.repeat(3000000)}"; var d = {"applyStartTrackingHref":"https:\\/\\/www.indeed.com\\/applystart?jk=9"};`)).kind, 'unknown');
  });
  test('a document that throws is unknown, never a thrown error', () => {
    g.document = { querySelectorAll: () => { throw new Error('boom'); }, querySelector: () => { throw new Error('boom'); } };
    assert.deepEqual(indeedApplyState(), { kind: 'unknown', applyStartUrl: null, href: null, easyApplyOnly: false });
  });
  test('no input yields easyApplyOnly true except indeed_apply', () => {
    for (const name of ['company-site.html', 'company-site-anchor-only.html', 'external.html', 'unknown.html']) {
      installHtml(fixture(name));
      assert.equal(indeedApplyState().easyApplyOnly, false, name);
    }
  });
  test('registered as a named extractor and self-contained (no module-level helper is referenced)', () => {
    assert.equal(EXTRACTORS.indeedApplyState, indeedApplyState);
    const src = indeedApplyState.toString();
    assert.doesNotMatch(src, /\b(MAX_SCRIPT_CHARS_GLOBAL|EXTRACTORS|classifyUrl|hostMatches)\b/);
    assert.match(src, /^function indeedApplyState\(listingJk\)/);
  });
});
