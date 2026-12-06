// @ts-check
/**
 * src/apply/account-code.js (PR C1): siteKey, parseSiteCodeMessage, pickCodeMessage. Pure functions over
 * synthetic Gmail message objects. No browser, no network, no Gmail.
 */
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { siteKey, parseSiteCodeMessage, pickCodeMessage } from '../src/apply/account-code.js';

const b64 = (/** @type {string} */ s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

/**
 * @param {{ id?: string, from?: string, subject?: string, text?: string|null, html?: string|null, internalDate?: number }} o
 */
function msg(o = {}) {
  /** @type {any[]} */
  const parts = [];
  if (o.text !== null && o.text !== undefined) parts.push({ mimeType: 'text/plain', body: { data: b64(o.text) } });
  if (o.html !== null && o.html !== undefined) parts.push({ mimeType: 'text/html', body: { data: b64(o.html) } });
  return {
    id: o.id ?? 'm1',
    internalDate: String(o.internalDate ?? 1_000_000),
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: o.from ?? 'Acme Careers <no-reply@mail.acme-hr.com>' },
        { name: 'Subject', value: o.subject ?? 'Your account' },
      ],
      parts,
    },
  };
}

const OPTS = { sentAfterMs: 1_000_000, siteHost: 'careers.acme-hr.com', company: 'Acme Robotics' };

describe('siteKey', () => {
  test('last two labels, lowercased', () => {
    assert.equal(siteKey('Careers.Acme-HR.com'), 'acme-hr.com');
    assert.equal(siteKey('acme-hr.com'), 'acme-hr.com');
    assert.equal(siteKey('a.b.c.example.org'), 'example.org');
  });
  test('three labels for a two-letter TLD under co/com/net/org/ac/gov/edu', () => {
    assert.equal(siteKey('jobs.acme.co.uk'), 'acme.co.uk');
    assert.equal(siteKey('www.uni.ac.uk'), 'uni.ac.uk');
    assert.equal(siteKey('x.firm.com.au'), 'firm.com.au');
    assert.equal(siteKey('a.b.agency.gov.uk'), 'agency.gov.uk');
    assert.equal(siteKey('a.b.school.edu.au'), 'school.edu.au');
    assert.equal(siteKey('a.b.thing.net.nz'), 'thing.net.nz');
    assert.equal(siteKey('a.b.thing.org.uk'), 'thing.org.uk');
  });
  test('a two-letter TLD under another label stays at two', () => {
    assert.equal(siteKey('a.b.acme.de'), 'acme.de');
    assert.equal(siteKey('jobs.acme.io'), 'acme.io');
  });
  test('degenerate input', () => {
    assert.equal(siteKey('localhost'), 'localhost');
    assert.equal(siteKey(''), '');
    assert.equal(siteKey(/** @type {any} */ (null)), '');
    assert.equal(siteKey('acme.com.'), 'acme.com');
  });
});

describe('parseSiteCodeMessage: happy path and sender (A1)', () => {
  test('a plain code from the same site key', () => {
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'Your verification code is 482913' }), OPTS), { code: '482913' });
  });
  test('"Your code is 482913." with a sentence-ending period', () => {
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'Your code is 482913.' }), OPTS), { code: '482913' });
  });
  test('code in the subject: "482913 is your Acme verification code"', () => {
    const m = msg({ subject: '482913 is your Acme verification code', text: 'Welcome aboard.' });
    assert.deepEqual(parseSiteCodeMessage(m, OPTS), { code: '482913' });
  });
  test('wrong sender with no host and no company mention is null (a bank code)', () => {
    const m = msg({ from: 'alerts@bigbank.com', subject: 'Security alert', text: 'Your verification code is 482913' });
    assert.equal(parseSiteCodeMessage(m, OPTS), null);
  });
  test('(b) another sender passes when the body names the landed host', () => {
    const m = msg({ from: 'noreply@vendor.example', text: 'Sign in to careers.acme-hr.com. Your verification code is 482913' });
    assert.deepEqual(parseSiteCodeMessage(m, OPTS), { code: '482913' });
  });
  test('(b) is case-insensitive', () => {
    const m = msg({ from: 'noreply@vendor.example', text: 'Sign in to Careers.ACME-HR.com. Your verification code is 482913' });
    assert.deepEqual(parseSiteCodeMessage(m, OPTS), { code: '482913' });
  });
  test('D1 attack: another domain whose body names the listing company, not the form host, with a code, is null', () => {
    // A planted listing says company "Chase"; the real Chase one-time code lands in the inbox and names Chase.
    const m = msg({ from: 'no-reply@alerts.chase-bank.example', subject: 'Chase security code', text: 'Chase: your one-time code is 482913. Chase will never ask for it.' });
    assert.equal(parseSiteCodeMessage(m, { sentAfterMs: 1_000_000, siteHost: 'careers.attacker-apply.example', company: 'Chase' }), null);
    assert.equal(parseSiteCodeMessage(m, { sentAfterMs: 1_000_000, siteHost: 'careers.attacker-apply.example' }), null);
  });
  test('D1: the company option no longer widens eligibility (Acme Robotics named, host not named)', () => {
    const m = msg({ from: 'noreply@vendor.example', subject: 'Acme Robotics: verification code', text: 'Your code is 482913' });
    assert.equal(parseSiteCodeMessage(m, OPTS), null);
    assert.equal(parseSiteCodeMessage(m, { ...OPTS, company: 'Acme' }), null);
  });
  test('sender lookalike domain does not satisfy (a)', () => {
    const m = msg({ from: 'x@acme-hr.com.evil.test', text: 'Your verification code is 482913' });
    assert.equal(parseSiteCodeMessage(m, OPTS), null);
  });
  test('.co.uk site key: sender mail.acme.co.uk matches host jobs.acme.co.uk', () => {
    const m = msg({ from: 'Acme <hr@mail.acme.co.uk>', text: 'Your verification code is 482913' });
    assert.deepEqual(parseSiteCodeMessage(m, { sentAfterMs: 1_000_000, siteHost: 'jobs.acme.co.uk' }), { code: '482913' });
  });
  test('.co.uk site key: another .co.uk sender does not match', () => {
    const m = msg({ from: 'Other <hr@mail.other.co.uk>', text: 'Your verification code is 482913' });
    assert.equal(parseSiteCodeMessage(m, { sentAfterMs: 1_000_000, siteHost: 'jobs.acme.co.uk' }), null);
  });
});

describe('parseSiteCodeMessage: time window', () => {
  test('older than sentAfterMs - 2000 is null', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 482913', internalDate: 997_999 }), OPTS), null);
  });
  test('exactly sentAfterMs - 2000 is accepted', () => {
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'verification code 482913', internalDate: 998_000 }), OPTS), { code: '482913' });
  });
  test('a missing or garbage internalDate is null', () => {
    const m = msg({ text: 'verification code 482913' });
    m.internalDate = 'soon';
    assert.equal(parseSiteCodeMessage(m, OPTS), null);
    delete m.internalDate;
    assert.equal(parseSiteCodeMessage(m, OPTS), null);
  });
});

describe('parseSiteCodeMessage: code extraction (A2, B1, B3)', () => {
  test('two different codes is null', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Your verification code is 482913. Old code: 111222' }), OPTS), null);
  });
  test('the same code twice is ok', () => {
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'Your verification code is 482913. Enter code 482913 to continue.' }), OPTS), { code: '482913' });
  });
  test('"AB123456" gives nothing', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Your verification code is AB123456' }), OPTS), null);
  });
  test('a hyphen-adjacent run is excluded', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Your verification code is 482-913' }), OPTS), null);
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code ref-482913' }), OPTS), null);
  });
  test('a decimal-adjacent run is excluded', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 3.482913' }), OPTS), null);
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 482913.55' }), OPTS), null);
  });
  test('a four-digit year 1900-2100 is rejected, 1899 and 2101 are not', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 2025' }), OPTS), null);
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 1900' }), OPTS), null);
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 2100' }), OPTS), null);
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'verification code 1899' }), OPTS), { code: '1899' });
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'verification code 2101' }), OPTS), { code: '2101' });
  });
  test('length bounds: 3 and 9 digits are rejected, 4 and 8 accepted', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 123' }), OPTS), null);
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 123456789' }), OPTS), null);
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'verification code 4821' }), OPTS), { code: '4821' });
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'verification code 48291357' }), OPTS), { code: '48291357' });
  });
  test('a zip code near no keyword is ignored', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Acme Robotics, 12 Main Street, Springfield 77389. Welcome!' }), OPTS), null);
  });
  test('a phone number near no keyword is ignored', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Questions? Call 8005551212 any time.' }), OPTS), null);
  });
  test('a phone number near a keyword is not a code', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Need a verification code? Call 8005551212' }), OPTS), null);
    assert.equal(parseSiteCodeMessage(msg({ text: 'Did not get your code? Call 800 555 1212' }), OPTS), null);
  });
  test('"800 555 1212" never joins', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Your verification code: call 800 555 1212' }), OPTS), null);
  });
  test('an isolated "482 913" pair joins into 6 digits', () => {
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'Your verification code is 482 913' }), OPTS), { code: '482913' });
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'Your verification code is 482 913.' }), OPTS), { code: '482913' });
  });
  test('only the FIRST digit run after a keyword counts', () => {
    // 3-digit run first: it fails the length rule, and the later 6-digit run has another digit run before it.
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code for step 3 is 482913' }), OPTS), null);
  });
  test('a run beyond 40 characters is not seen', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: `verification code${' '.repeat(5)}${'x'.repeat(45)} 482913` }), OPTS), null);
  });
  test('the preceding run counts: "482913 is your code" in the body', () => {
    assert.deepEqual(parseSiteCodeMessage(msg({ text: 'Hello. 482913 is your one-time code.' }), OPTS), { code: '482913' });
  });
  test('each keyword is recognized', () => {
    for (const kw of ['code', 'verification', 'verify', 'one-time', 'otp', 'passcode', 'security code']) {
      assert.deepEqual(parseSiteCodeMessage(msg({ text: `Your ${kw}: 482913` }), OPTS), { code: '482913' }, kw);
    }
  });
  test('keyword matching is whole-word: "barcode 482913" has no keyword', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Your barcode 482913' }), OPTS), null);
  });
  test('no code and no link is null', () => {
    assert.equal(parseSiteCodeMessage(msg({ text: 'Welcome to Acme!' }), OPTS), null);
  });
  test('garbage message objects are null, never a throw', () => {
    for (const m of [null, undefined, {}, { payload: null }, 'x', 7]) {
      assert.equal(parseSiteCodeMessage(/** @type {any} */ (m), OPTS), null);
    }
    assert.equal(parseSiteCodeMessage(msg({ text: 'verification code 482913' }), /** @type {any} */ (undefined)), null);
  });
});

describe('parseSiteCodeMessage: body handling and links (A4)', () => {
  test('HTML only: tags stripped, entities decoded, whitespace folded', () => {
    const html = '<html><style>.c{color:red}</style><body><p>Your&nbsp;verification</p><p><b>code</b>&nbsp;is</p><h1>482&#8203;913</h1></body></html>';
    // a zero-width space inside the digits breaks the run: no code
    assert.equal(parseSiteCodeMessage(msg({ text: null, html }), OPTS), null);
    const ok = '<html><body><p>Your&nbsp;verification</p><p><b>code</b>&nbsp;is</p><h1>482913</h1></body></html>';
    assert.deepEqual(parseSiteCodeMessage(msg({ text: null, html: ok }), OPTS), { code: '482913' });
  });
  test('HTML entity &amp; and numeric entities decode', () => {
    const ok = '<p>Your verification code is&#32;<b>482&#x39;13</b></p>';
    assert.deepEqual(parseSiteCodeMessage(msg({ text: null, html: ok }), OPTS), { code: '482913' });
  });
  test('the text/plain part wins over the HTML part', () => {
    const m = msg({ text: 'Your verification code is 482913', html: '<p>Your verification code is 999888</p>' });
    assert.deepEqual(parseSiteCodeMessage(m, OPTS), { code: '482913' });
  });
  test('a link and no code returns {link:true}', () => {
    const m = msg({ text: 'Confirm your email: https://careers.acme-hr.com/verify?t=abc123' });
    assert.deepEqual(parseSiteCodeMessage(m, OPTS), { link: true });
  });
  test('a link in HTML only returns {link:true}', () => {
    const m = msg({ text: null, html: '<a href="https://careers.acme-hr.com/confirm/xyz">Confirm</a>' });
    assert.deepEqual(parseSiteCodeMessage(m, OPTS), { link: true });
  });
  test('both a code and a link: the code wins', () => {
    const m = msg({ text: 'Your verification code is 482913 or click https://careers.acme-hr.com/verify?t=abc' });
    assert.deepEqual(parseSiteCodeMessage(m, OPTS), { code: '482913' });
  });
  test('a link from an ineligible sender is null', () => {
    const m = msg({ from: 'x@elsewhere.test', text: 'Confirm: https://elsewhere.test/verify?t=abc' });
    assert.equal(parseSiteCodeMessage(m, OPTS), null);
  });
  test('a too-old link-only message is null', () => {
    const m = msg({ text: 'Confirm: https://careers.acme-hr.com/verify?t=abc', internalDate: 1 });
    assert.equal(parseSiteCodeMessage(m, OPTS), null);
  });
});

describe('pickCodeMessage (A3)', () => {
  test('the newest message that parses wins', () => {
    const msgs = [
      msg({ id: 'old', text: 'verification code 111222', internalDate: 1_001_000 }),
      msg({ id: 'new', text: 'verification code 333444', internalDate: 1_009_000 }),
      msg({ id: 'mid', text: 'verification code 555666', internalDate: 1_005_000 }),
    ];
    assert.deepEqual(pickCodeMessage(msgs, OPTS), { code: '333444', id: 'new' });
  });
  test('the newest message is skipped when it does not parse', () => {
    const msgs = [
      msg({ id: 'junk', text: 'Welcome!', internalDate: 1_009_000 }),
      msg({ id: 'ok', text: 'verification code 555666', internalDate: 1_005_000 }),
    ];
    assert.deepEqual(pickCodeMessage(msgs, OPTS), { code: '555666', id: 'ok' });
  });
  test('a spent message id is skipped, so a rejected code is never re-entered', () => {
    const msgs = [
      msg({ id: 'new', text: 'verification code 333444', internalDate: 1_009_000 }),
      msg({ id: 'old', text: 'verification code 111222', internalDate: 1_001_000 }),
    ];
    assert.deepEqual(pickCodeMessage(msgs, { ...OPTS, spent: new Set(['new']) }), { code: '111222', id: 'old' });
    assert.equal(pickCodeMessage(msgs, { ...OPTS, spent: new Set(['new', 'old']) }), null);
  });
  test('a newer link-only message does not beat an older code message', () => {
    const msgs = [
      msg({ id: 'link', text: 'Confirm: https://careers.acme-hr.com/verify?t=abc', internalDate: 1_009_000 }),
      msg({ id: 'code', text: 'verification code 555666', internalDate: 1_005_000 }),
    ];
    assert.deepEqual(pickCodeMessage(msgs, OPTS), { code: '555666', id: 'code' });
  });
  test('link only returns {link:true}', () => {
    const msgs = [msg({ id: 'link', text: 'Confirm: https://careers.acme-hr.com/verify?t=abc' })];
    assert.deepEqual(pickCodeMessage(msgs, OPTS), { link: true, id: 'link' });
  });
  test('empty, non-array and ineligible lists are null', () => {
    assert.equal(pickCodeMessage([], OPTS), null);
    assert.equal(pickCodeMessage(/** @type {any} */ (null), OPTS), null);
    assert.equal(pickCodeMessage([msg({ from: 'x@y.test', text: 'verification code 482913' })], OPTS), null);
  });
  test('the input list is not mutated', () => {
    const msgs = [msg({ id: 'a', internalDate: 1_001_000, text: 'verification code 111222' }), msg({ id: 'b', internalDate: 1_009_000, text: 'verification code 333444' })];
    pickCodeMessage(msgs, OPTS);
    assert.deepEqual(msgs.map((m) => m.id), ['a', 'b']);
  });
});

describe('parseSiteCodeMessage: rule (b) hostname boundary', () => {
  const H = { sentAfterMs: 1_000_000, siteHost: 'ase.com' };
  const viaBody = (/** @type {string} */ t) => parseSiteCodeMessage(msg({ from: 'noreply@vendor.example', text: `Your verification code is 482913. ${t}` }), H);
  test('rejected: ase.com inside chase.com', () => assert.equal(viaBody('Chase: chase.com'), null));
  test('rejected: ase.com.evil.io', () => assert.equal(viaBody('Visit ase.com.evil.io now.'), null));
  test('rejected: my_ase.com', () => assert.equal(viaBody('my_ase.com'), null));
  test('rejected: my-ase.com', () => assert.equal(viaBody('my-ase.com'), null));
  test('accepted: https://ase.com/verify', () => assert.deepEqual(viaBody('Go to https://ase.com/verify'), { code: '482913' }));
  test('accepted: user@ase.com', () => assert.deepEqual(viaBody('Sent to user@ase.com'), { code: '482913' }));
  test('accepted: https://ase.com:8443/x', () => assert.deepEqual(viaBody('https://ase.com:8443/x'), { code: '482913' }));
  test('accepted: (ase.com)', () => assert.deepEqual(viaBody('Sign in at (ase.com)'), { code: '482913' }));
  test('accepted: ase.com. at a sentence end', () => assert.deepEqual(viaBody('Sign in at ase.com.'), { code: '482913' }));
  test('the subject counts too', () => {
    const m = msg({ from: 'noreply@vendor.example', subject: 'ase.com verification', text: 'Your verification code is 482913' });
    assert.deepEqual(parseSiteCodeMessage(m, H), { code: '482913' });
  });
});
