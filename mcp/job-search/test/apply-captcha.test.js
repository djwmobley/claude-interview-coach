// @ts-check
/**
 * src/apply/captcha.js: the shared captcha classifier and detector every apply adapter uses. Pure host
 * classification (WHATWG URL, exact or dot-suffix host match) plus detectCaptcha against a scripted fake
 * capability. No browser, no network.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { classifyCaptchaHost, detectCaptcha, CAPTCHA_SELECTOR } from '../src/apply/captcha.js';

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

describe('Turnstile detection (PR C2, B10: detection only)', () => {
  test('challenges.cloudflare.com is a turnstile host, exact or dot-suffix only', () => {
    assert.equal(classifyCaptchaHost('https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/ov2/av0/rcv/x'), 'turnstile');
    assert.equal(classifyCaptchaHost('https://CHALLENGES.CLOUDFLARE.COM/x'), 'turnstile');
    for (const u of ['https://challenges.cloudflare.com.evil.net/', 'https://evilchallenges.cloudflare.com/', 'https://cloudflare.com/', 'https://www.cloudflare.com/x']) {
      assert.equal(classifyCaptchaHost(u), null, u);
    }
  });
  test('the selector probe includes .cf-turnstile', () => {
    assert.match(CAPTCHA_SELECTOR, /\.cf-turnstile/);
  });
  test('a Turnstile frame is detected through the frame check', async () => {
    const cap = fakeCap({ frames: () => [{ url: 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/x', text: '' }] });
    assert.deepEqual(await detectCaptcha(/** @type {any} */ (cap), { settleMs: 0, solveWaitMs: 0 }), { kind: 'turnstile', via: 'frame' });
  });
  test('a .cf-turnstile element is detected through the selector probe', async () => {
    const cap = fakeCap({ waitFor: (/** @type {string} */ sel) => (sel.includes('.cf-turnstile') ? { tagName: 'div' } : null) });
    assert.deepEqual(await detectCaptcha(/** @type {any} */ (cap), { settleMs: 0, solveWaitMs: 0 }), { kind: 'unknown', via: 'selector' });
  });
  test('there is no wait helper: waitForCaptchaCleared is not exported', async () => {
    const mod = await import('../src/apply/captcha.js');
    assert.equal('waitForCaptchaCleared' in mod, false);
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
      return o.waitFor ? o.waitFor(sel, opts) : null;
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
    assert.deepEqual(await detectCaptcha(cap, { settleMs: 0, solveWaitMs: 0 }), { kind: 'hcaptcha', via: 'frame' });
  });

  test('a reCAPTCHA frame is detected', async () => {
    const cap = fakeCap({ frames: () => [{ url: 'https://www.google.com/recaptcha/api2/bframe', text: '' }] });
    assert.deepEqual(await detectCaptcha(cap, { settleMs: 0, solveWaitMs: 0 }), { kind: 'recaptcha', via: 'frame' });
  });

  test('a lookalike frame is not a captcha', async () => {
    const cap = fakeCap({ frames: () => [{ url: 'https://evilhcaptcha.com/x', text: '' }, { url: 'about:blank', text: '' }] });
    assert.equal(await detectCaptcha(cap, { settleMs: 0, solveWaitMs: 0 }), null);
  });

  test('the .g-recaptcha and .h-captcha selectors are probed', async () => {
    const cap = fakeCap({ waitFor: (/** @type {string} */ sel) => (sel.includes('.h-captcha') && sel.includes('.g-recaptcha') ? { tagName: 'div', text: '' } : null) });
    const hit = await detectCaptcha(cap, { settleMs: 0, solveWaitMs: 0 });
    assert.equal(hit?.via, 'selector');
  });

  test('a capability without pageState does not throw', async () => {
    assert.equal(await detectCaptcha(fakeCap({ noPageState: true }), { settleMs: 0, solveWaitMs: 0 }), null);
  });

  test('waits settleMs (via the injected sleep) BEFORE reading frames, so a late frame is caught', async () => {
    let settled = false;
    const cap = fakeCap({ frames: () => (settled ? [{ url: 'https://hcaptcha.com/x', text: '' }] : []) });
    const sleeps = [];
    const hit = await detectCaptcha(cap, { settleMs: 1500, solveWaitMs: 0, sleep: async (/** @type {number} */ ms) => { sleeps.push(ms); settled = true; } });
    assert.deepEqual(sleeps, [1500]);
    assert.equal(hit?.kind, 'hcaptcha');
  });
});

describe('solved widgets do not park', () => {
  const tsUrl = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/x';

  test('a Turnstile frame reading Success! is not a captcha', async () => {
    const cap = fakeCap({ frames: () => [{ url: tsUrl, text: 'Success!' }] });
    assert.equal(await detectCaptcha(cap, { solveWaitMs: 0 }), null);
  });

  test('a non-empty response token is not a captcha (any provider)', async () => {
    const cap = fakeCap({
      frames: () => [{ url: 'https://newassets.hcaptcha.com/captcha/v1/a/hcaptcha.html', text: '' }],
      waitFor: (/** @type {string} */ _sel, /** @type {any} */ o) => (o?.all ? [{ name: 'h-captcha-response', value: 'P0_abc' }] : null),
    });
    assert.equal(await detectCaptcha(cap, { solveWaitMs: 0 }), null);
  });

  test('an unsolved widget with an empty token still parks', async () => {
    const cap = fakeCap({
      frames: () => [{ url: tsUrl, text: 'Verify you are human' }],
      waitFor: (/** @type {string} */ _sel, /** @type {any} */ o) => (o?.all ? [{ name: 'cf-turnstile-response', value: '' }] : null),
    });
    assert.deepEqual(await detectCaptcha(cap, { solveWaitMs: 0 }), { kind: 'turnstile', via: 'frame' });
  });

  const hcUrl = 'https://newassets.hcaptcha.com/captcha/v1/a/hcaptcha.html';

  test('one solved widget plus one unsolved widget parks', async () => {
    const cap = fakeCap({
      frames: () => [{ url: tsUrl, text: '' }, { url: hcUrl, text: 'Verify' }],
      waitFor: (/** @type {string} */ _sel, /** @type {any} */ o) => (o?.all ? [{ name: 'cf-turnstile-response', value: 'tok' }, { name: 'h-captcha-response', value: '' }] : null),
    });
    assert.ok(await detectCaptcha(cap, { solveWaitMs: 0 }));
  });

  test('two solved widgets (token and frame success) clear', async () => {
    const cap = fakeCap({
      frames: () => [{ url: tsUrl, text: '' }, { url: hcUrl, text: 'Success!' }],
      waitFor: (/** @type {string} */ _sel, /** @type {any} */ o) => (o?.all ? [{ name: 'cf-turnstile-response', value: 'tok' }, { name: 'h-captcha-response', value: '' }] : null),
    });
    assert.equal(await detectCaptcha(cap, { solveWaitMs: 0 }), null);
  });

  test('a single solved widget still clears', async () => {
    const cap = fakeCap({
      frames: () => [{ url: tsUrl, text: '' }],
      waitFor: (/** @type {string} */ _sel, /** @type {any} */ o) => (o?.all ? [{ name: 'cf-turnstile-response', value: 'tok' }] : null),
    });
    assert.equal(await detectCaptcha(cap, { solveWaitMs: 0 }), null);
  });

  test('a widget that reaches success within the bounded wait does not park', async () => {
    let polls = 0;
    const cap = fakeCap({ frames: () => [{ url: tsUrl, text: polls >= 3 ? 'Success!' : 'Verifying...' }] });
    assert.equal(await detectCaptcha(cap, { sleep: async () => { polls += 1; } }), null);
    assert.ok(polls >= 3);
  });

  test('a widget that never solves parks after the bounded wait, not before', async () => {
    const cap = fakeCap({ frames: () => [{ url: tsUrl, text: 'Verifying...' }] });
    /** @type {number[]} */
    const sleeps = [];
    const hit = await detectCaptcha(cap, { sleep: async (/** @type {number} */ ms) => { sleeps.push(ms); } });
    assert.equal(hit?.kind, 'turnstile');
    assert.equal(sleeps.reduce((a, b) => a + b, 0), 15000);
  });
});

describe('invisible and score-based captchas do not park', () => {
  const anchorInv = 'https://www.google.com/recaptcha/api2/anchor?ar=1&k=KEY&size=invisible&hl=en';
  const anchorVis = 'https://www.google.com/recaptcha/api2/anchor?ar=1&k=KEY&size=normal&hl=en';
  const bframe = 'https://www.google.com/recaptcha/api2/bframe?hl=en&k=KEY';
  const tsUrl = 'https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/g/turnstile/if/x';
  const opts = { settleMs: 0, solveWaitMs: 0 };
  /** The selector probe hits (.g-recaptcha or an iframe title) and the badge is present. */
  const badgeWaitFor = (/** @type {string} */ sel) => (sel === '.grecaptcha-badge' || sel.startsWith('.g-recaptcha,') ? { tagName: 'div' } : null);

  test('an invisible anchor, its offscreen bframe and the badge do not park', async () => {
    const cap = fakeCap({ frames: () => [{ url: anchorInv, text: '' }, { url: bframe, text: '', visible: false }], waitFor: badgeWaitFor });
    assert.equal(await detectCaptcha(cap, opts), null);
  });

  test('a bframe with no geometry (frameElement threw) beside an invisible anchor parks', async () => {
    const cap = fakeCap({ frames: () => [{ url: anchorInv, text: '' }, { url: bframe, text: '' }], waitFor: badgeWaitFor });
    assert.deepEqual(await detectCaptcha(cap, opts), { kind: 'recaptcha', via: 'frame' });
  });

  test('a badge plus a visible unloaded .g-recaptcha checkbox div parks; data-size invisible does not', async () => {
    const wf = (/** @type {boolean} */ visibleDiv) => (/** @type {string} */ sel) => (
      sel === '.grecaptcha-badge' || sel.startsWith('.g-recaptcha,') || (visibleDiv && sel.includes('.g-recaptcha:not([data-size="invisible"])')) ? { tagName: 'div' } : null);
    assert.deepEqual(await detectCaptcha(fakeCap({ waitFor: wf(true) }), opts), { kind: 'unknown', via: 'selector' });
    assert.equal(await detectCaptcha(fakeCap({ waitFor: wf(false) }), opts), null);
  });

  test('a badge with no frames (v3) does not park', async () => {
    assert.equal(await detectCaptcha(fakeCap({ waitFor: badgeWaitFor }), opts), null);
  });

  test('a visible checkbox anchor that is unsolved parks', async () => {
    const cap = fakeCap({ frames: () => [{ url: anchorVis, text: '' }], waitFor: (/** @type {string} */ _sel, /** @type {any} */ o) => (o?.all ? [{ name: 'g-recaptcha-response', value: '' }] : null) });
    assert.deepEqual(await detectCaptcha(cap, opts), { kind: 'recaptcha', via: 'frame' });
  });

  test('a visible bframe challenge (invisible anchor escalated, real size reported) parks', async () => {
    const cap = fakeCap({ frames: () => [{ url: anchorInv, text: '' }, { url: bframe, text: '', width: 400, height: 580, visible: true }] });
    assert.deepEqual(await detectCaptcha(cap, opts), { kind: 'recaptcha', via: 'frame' });
  });

  test('an invisible widget plus a visible unsolved Turnstile parks', async () => {
    const cap = fakeCap({
      frames: () => [{ url: anchorInv, text: '' }, { url: tsUrl, text: 'Verify you are human' }],
      waitFor: (/** @type {string} */ sel, /** @type {any} */ o) => (o?.all ? [{ name: 'cf-turnstile-response', value: '' }] : badgeWaitFor(sel)),
    });
    assert.deepEqual(await detectCaptcha(cap, opts), { kind: 'turnstile', via: 'frame' });
  });

  test('a badge plus an unframed .cf-turnstile element still parks', async () => {
    const cap = fakeCap({ waitFor: (/** @type {string} */ sel) => (sel === '.grecaptcha-badge' || sel.includes('.cf-turnstile') ? { tagName: 'div' } : null) });
    assert.deepEqual(await detectCaptcha(cap, opts), { kind: 'unknown', via: 'selector' });
  });

  test('a zero-size or hidden reCAPTCHA frame does not park', async () => {
    const cap = fakeCap({ frames: () => [{ url: anchorVis, text: '', width: 0, height: 0 }, { url: bframe, text: '', visible: false }], waitFor: badgeWaitFor });
    assert.equal(await detectCaptcha(cap, opts), null);
  });
});

describe('pageState reports frame geometry; an escalated challenge parks', () => {
  const anchorInv = 'https://www.google.com/recaptcha/api2/anchor?ar=1&k=KEY&size=invisible&hl=en';
  const bframe = 'https://www.google.com/recaptcha/api2/bframe?hl=en&k=KEY';
  /** A fake element chain: each entry is one node's computed style, innermost first. */
  const elOf = (/** @type {any} */ rect, /** @type {any[]} */ styles) => {
    /** @type {any} */
    let parent = null;
    for (let i = styles.length - 1; i >= 0; i--) parent = { nodeType: 1, parentElement: parent, style: styles[i] };
    const w = { innerWidth: 1200, innerHeight: 800, getComputedStyle: (/** @type {any} */ n) => n.style };
    for (let n = parent; n; n = n.parentElement) n.ownerDocument = { defaultView: w };
    // after the loop, parent is the innermost node: the iframe element itself
    parent.getBoundingClientRect = () => rect;
    return parent;
  };
  const shown = { display: 'block', visibility: 'visible', opacity: '1' };
  const box = { left: 400, top: 100, right: 800, bottom: 680, width: 400, height: 580 };

  test('FRAME_GEOMETRY_FN: on-screen challenge is visible; hidden, transparent, display none or offscreen is not', async () => {
    const { FRAME_GEOMETRY_FN } = await import('../src/apply/apply-capability.js');
    assert.deepEqual(FRAME_GEOMETRY_FN(elOf(box, [shown, shown])), { width: 400, height: 580, visible: true });
    assert.equal(FRAME_GEOMETRY_FN(elOf(box, [shown, { ...shown, visibility: 'hidden' }])).visible, false);
    assert.equal(FRAME_GEOMETRY_FN(elOf(box, [shown, { ...shown, opacity: '0' }])).visible, false);
    assert.equal(FRAME_GEOMETRY_FN(elOf(box, [{ ...shown, display: 'none' }])).visible, false);
    const off = { left: -10000, top: -10000, right: -9600, bottom: -9420, width: 400, height: 580 };
    assert.equal(FRAME_GEOMETRY_FN(elOf(off, [shown])).visible, false);
  });

  test('pageState adds width, height, visible per frame; the escalated bframe parks, the preloaded one does not', async () => {
    const { makeApplyCapability } = await import('../src/apply/apply-capability.js');
    const tiny = { left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 };
    const mk = (/** @type {any} */ bframeEl) => {
      const frame = (/** @type {string} */ url, /** @type {any} */ el) => ({
        url: () => url,
        $eval: async () => '',
        frameElement: async () => ({ evaluate: async (/** @type {any} */ fn) => fn(el) }),
      });
      const main = {};
      const page = {
        $eval: async () => ({ text: '' }),
        mainFrame: () => main,
        frames: () => [main, frame(anchorInv, elOf(tiny, [shown])), frame(bframe, bframeEl)],
        url: () => 'https://x.example/',
        waitForSelector: async () => null,
      };
      const real = makeApplyCapability(/** @type {any} */ (page), { signal: new AbortController().signal, applicationId: 1, outputRoot: '/tmp' });
      // pageState is the real one under test; the selector probes see no widget container in this fake page.
      return { pageState: real.pageState, waitFor: async () => null };
    };
    const escalated = mk(elOf(box, [shown, shown]));
    const st = await escalated.pageState();
    assert.deepEqual(st.frames.map((/** @type {any} */ f) => [f.width, f.height, f.visible]), [[1, 1, true], [400, 580, true]]);
    assert.deepEqual(await detectCaptcha(escalated, { settleMs: 0, solveWaitMs: 0 }), { kind: 'recaptcha', via: 'frame' });
    const preloaded = mk(elOf(box, [shown, { ...shown, visibility: 'hidden' }]));
    assert.equal((await preloaded.pageState()).frames[1].visible, false);
    assert.equal(await detectCaptcha(preloaded, { settleMs: 0, solveWaitMs: 0 }), null);
  });
});
