// @ts-check
/**
 * S1 soleSignInControl: consent, privacy, terms, accessibility and Close chrome is navigation, not a second
 * control. Pure, no DB, no browser.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { soleSignInControl } from '../src/apply/adapters/company-site.js';

const URL0 = 'https://myjobs.adp.com/acme/cx/job-details?reqId=1';
const btn = (/** @type {number} */ idx, /** @type {string} */ name) => ({ idx, role: 'button', name, host: '', labels: [name] });
const lnk = (/** @type {number} */ idx, /** @type {string} */ name, host = 'www.adp.com') => ({ idx, role: 'link', name, host, labels: [name] });

test('Sign in beside Close and cross-host privacy, cookie, terms and accessibility chrome is the sole control', () => {
  const controls = [
    btn(0, 'Sign in'), btn(1, 'Close'), lnk(2, 'Employer Privacy Policy'), lnk(3, 'ADP Privacy Statement'),
    lnk(4, 'Cookie Privacy Statement'), lnk(5, 'Google Terms of Service', 'policies.google.com'), btn(6, 'Cookie settings'), lnk(7, 'Accessibility'),
  ];
  const c = soleSignInControl(controls, URL0);
  assert.equal(c && c.idx, 0);
});

test('Sign in beside a real Apply control, or a second unrelated control, still gives null', () => {
  assert.equal(soleSignInControl([btn(0, 'Sign in'), btn(1, 'Close'), btn(2, 'Apply now')], URL0), null);
  assert.equal(soleSignInControl([btn(0, 'Sign in'), lnk(1, 'Privacy'), btn(2, 'Search jobs')], URL0), null);
  assert.equal(soleSignInControl([btn(0, 'Close'), lnk(1, 'Privacy')], URL0), null);
});
