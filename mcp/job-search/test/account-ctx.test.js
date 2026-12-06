// @ts-check
/**
 * src/apply/account-ctx.js (PR C2): ctx.credentialsFor(formHost) and ctx.gmailCodeFor(formHost, sentAfterMs),
 * plus gmail-verify's listRecentMessages. Fakes only: no credential store, no Gmail, no powershell.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SCOPE_GMAIL_READONLY } from '../src/core/google.js';
import { makeCredentialsFor, makeGmailCodeFor } from '../src/apply/account-ctx.js';
import { listRecentMessages, GMAIL_MESSAGES_URL, isGmailAuthReason } from '../src/apply/gmail-verify.js';

describe('credentialsFor', () => {
  /** @param {string[]} calls */
  const raw = (calls) => ({
    read: async (/** @type {string} */ h) => { calls.push(`read:${h}`); return null; },
    write: async (/** @type {string} */ h, /** @type {string} */ u) => { calls.push(`write:${h}:${u}`); },
    delete: async (/** @type {string} */ h) => { calls.push(`delete:${h}`); },
    generatePassword: () => 'pw',
  });
  test('keys the credential by the host it was given, lowercased, never by the tenant host', async () => {
    /** @type {string[]} */
    const calls = [];
    const cf = makeCredentialsFor(raw(calls));
    const c = cf('Careers.Acme-HR.com');
    assert.equal(c.target, 'ic-jobsearch/careers.acme-hr.com');
    await c.read();
    await c.write('me@example.com', 'pw');
    await c.delete?.();
    assert.deepEqual(calls, ['read:careers.acme-hr.com', 'write:careers.acme-hr.com:me@example.com', 'delete:careers.acme-hr.com']);
  });
  test('an IP, a host with a port, or a non-string throws VALIDATION', () => {
    const cf = makeCredentialsFor(raw([]));
    for (const h of ['10.0.0.5', '[::1]', 'host.example:8443', '', 'nodot', /** @type {any} */ (null)]) {
      assert.throws(() => cf(h), (/** @type {any} */ e) => e.code === 'VALIDATION', String(h));
    }
  });
  test('a store without delete reports delete as unavailable', () => {
    const cf = makeCredentialsFor({ read: async () => null, write: async () => {}, generatePassword: () => 'x' });
    assert.equal(cf('a.example.com').delete, null);
  });
});

describe('gmailCodeFor', () => {
  test('passes sentAfterMs to the lister and returns its messages; formHost adds no filter', async () => {
    /** @type {any[]} */
    const seen = [];
    const g = makeGmailCodeFor({ listMessages: async (/** @type {any} */ o) => { seen.push(o); return { ok: true, messages: [{ id: 'a' }] }; } });
    assert.deepEqual(await g('careers.acme-hr.com', 123456), { ok: true, messages: [{ id: 'a' }] });
    assert.deepEqual(seen, [{ sentAfterMs: 123456 }]);
  });
  test('a throwing lister is a typed failure with no message text', async () => {
    const g = makeGmailCodeFor({ listMessages: async () => { throw new Error('secret body 482913'); } });
    const r = await g('a.example.com', 1);
    assert.deepEqual(r, { ok: false, reason: 'gmail_error' });
  });
});

describe('listRecentMessages', () => {
  /** @type {string} */
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'acct-gmail-')); });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const okDeps = { getAccessToken: async () => ({ token: 'zz-token', expiry: '2099-01-01T00:00:00.000Z' }) };
  const tokenFile = () => {
    const f = path.join(tmp, 'token.json');
    fs.writeFileSync(f, JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r', scopes: [SCOPE_GMAIL_READONLY] }));
    return f;
  };
  test('queries after:<seconds> with no sender filter, max 10, and returns the full messages with ids', async () => {
    /** @type {string[]} */
    const urls = [];
    const many = Array.from({ length: 14 }, (_, i) => ({ id: `m${i}` }));
    const fetchFn = async (/** @type {string} */ url) => {
      urls.push(url);
      const u = new URL(url);
      if (u.pathname === new URL(GMAIL_MESSAGES_URL).pathname) return { status: 200, json: async () => ({ messages: many }) };
      return { status: 200, json: async () => ({ id: u.pathname.split('/').pop(), internalDate: '1', payload: {} }) };
    };
    const r = await listRecentMessages({ tokenFile: tokenFile(), sentAfterMs: 1_800_000_000_000, fetch: /** @type {any} */ (fetchFn), deps: okDeps });
    assert.equal(r.ok, true);
    assert.equal(/** @type {any} */ (r).messages.length, 10);
    const q = new URL(urls[0]).searchParams;
    assert.equal(q.get('q'), 'after:1800000000');
    assert.equal(q.get('maxResults'), '10');
    assert.doesNotMatch(String(q.get('q')), /from:|subject:/);
  });
  test('a 401 and a missing token file are auth reasons', async () => {
    const fetch401 = async () => ({ status: 401, json: async () => ({}) });
    const r = await listRecentMessages({ tokenFile: tokenFile(), sentAfterMs: 1, fetch: /** @type {any} */ (fetch401), deps: okDeps });
    assert.deepEqual(r, { ok: false, reason: 'gmail_list_401' });
    const r2 = await listRecentMessages({ tokenFile: path.join(tmp, 'missing.json'), sentAfterMs: 1 });
    assert.equal(r2.ok, false);
    assert.equal(isGmailAuthReason(/** @type {any} */ (r2).reason), true);
    assert.equal(isGmailAuthReason('gmail_get_401'), true);
    assert.equal(isGmailAuthReason('gmail_list_http_500'), false);
  });
});
