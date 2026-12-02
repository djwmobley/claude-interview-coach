// @ts-check
/**
 * src/apply/captcha.js: the shared captcha classifier and detector every apply adapter uses. Pure host
 * classification (WHATWG URL, exact or dot-suffix host match) plus detectCaptcha against a scripted fake
 * capability. No browser, no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCaptchaHost, detectCaptcha } from '../src/apply/captcha.js';

describe('classifyCaptchaHost', () => {
  test('accepts the real reCAPTCHA and hCaptcha hosts', () => {
    assert.equal(classifyCaptchaHost('https://www.google.com/recaptcha/api2/anchor?k=1'), 'recaptcha');
    assert.equal(classifyCaptchaHost('https://www.recaptcha.net/recaptcha/api2/anchor'), 'recaptcha');
    assert.equal(classifyCaptchaHost('https://recaptcha.net/anything'), 'recaptcha');
    assert.equal(classifyCaptchaHost('https://hcaptcha.com/1/api.js'), 'hcaptcha');
    assert.equal(classifyCaptchaHost('https://newassets.hcaptcha.com/captcha/v1/x/static/hcaptcha.html'), 'hcaptcha');
    assert.equal(classifyCaptchaHost('https://NEWASSETS.HCAPTCHA.COM/x'), 'hcaptcha');
    assert.equal(classifyCaptchaHost('https://hcaptcha.com:443/x'), 'hcaptcha');
  });

  test('rejects lookalike hosts and unrelated google.com paths', () => {
    for (const u of [
      'https://evilhcaptcha.com/', 'https://hcaptcha.com.evil.net/', 'https://nothcaptcha.com/x',
      'https://www.google.com/maps/embed', 'https://www.google.com/', 'https://www.google.com/recaptchaX',
      'https://www.recaptcha.net/other', 'https://evil-recaptcha.net/', 'https://recaptcha.net.evil.test/',
      'not a url', '', null, undefined, 'about:blank',
    ]) {
      assert.equal(classifyCaptchaHost(/** @type {any} */ (u)), null, String(u));
    }
  });
});

/** @param {{ waitFor?: any, frames?: () => Array<{ url: string, text: string }>, noPageState?: boolean }} o */
function fakeCap(o = {}) {
  /** @type {any[]} */
  const calls = [];
  /** @type {any} */
  const cap = {
    calls,
    async waitFor(/** @type {string} */ sel, /** @type {any} */ opts) {
      calls.push(['waitFor', sel, opts]);
      return o.waitFor ? o.waitFor(sel) : null;
    },
  };
  if (!o.noPageState) {
    cap.pageState = async () => { calls.push(['pageState']); return { url: 'https://x.icims.com/', frames: o.frames ? o.frames() : [] }; };
  }
  return cap;
}

describe('detectCaptcha', () => {
  test('an hCaptcha frame is detected', async () => {
    const cap = fakeCap({ frames: () => [{ url: 'https://newassets.hcaptcha.com/captcha/v1/a/hcaptcha.html', text: '' }] });
    assert.deepEqual(await detectCaptcha(cap, { settleMs: 0 }), { kind: 'hcaptcha', via: 'frame' });
  });

  test('a reCAPTCHA frame is detected', async () => {
    const cap = fakeCap({ frames: () => [{ url: 'https://www.google.com/recaptcha/api2/bframe', text: '' }] });
    assert.deepEqual(await detectCaptcha(cap, { settleMs: 0 }), { kind: 'recaptcha', via: 'frame' });
  });

  test('a lookalike frame is not a captcha', async () => {
    const cap = fakeCap({ frames: () => [{ url: 'https://evilhcaptcha.com/x', text: '' }, { url: 'about:blank', text: '' }] });
    assert.equal(await detectCaptcha(cap, { settleMs: 0 }), null);
  });

  test('the .g-recaptcha and .h-captcha selectors are probed', async () => {
    const cap = fakeCap({ waitFor: (/** @type {string} */ sel) => (sel.includes('.h-captcha') && sel.includes('.g-recaptcha') ? { tagName: 'div', text: '' } : null) });
    const hit = await detectCaptcha(cap, { settleMs: 0 });
    assert.equal(hit?.via, 'selector');
  });

  test('a capability without pageState does not throw', async () => {
    assert.equal(await detectCaptcha(fakeCap({ noPageState: true }), { settleMs: 0 }), null);
  });

  test('waits settleMs (via the injected sleep) BEFORE reading frames, so a late frame is caught', async () => {
    let settled = false;
    const cap = fakeCap({ frames: () => (settled ? [{ url: 'https://hcaptcha.com/x', text: '' }] : []) });
    const sleeps = [];
    const hit = await detectCaptcha(cap, { settleMs: 1500, sleep: async (/** @type {number} */ ms) => { sleeps.push(ms); settled = true; } });
    assert.deepEqual(sleeps, [1500]);
    assert.equal(hit?.kind, 'hcaptcha');
  });
});
