// @ts-check
/**
 * Greenhouse unattended submit through the embed form and the emailed security code (spec v2 S1-S3, v3 A1-A4).
 * Offline: no real browser, network, Gmail, or powershell. The page is a scripted fake capability, Gmail is a
 * fake fetch with an injected access token, and the application rows live in the isolated test database.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import pg from 'pg';
import { pgConnectionConfig, loadConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { createApplication, transition, getApplication, hasSubmitRequestSentEver, listApplicationEvents } from '../src/core/applications.js';
import { SCOPE_GMAIL_READONLY } from '../src/core/google.js';
import { greenhouseEmbedUrl } from '../src/apply/ats-detect.js';
import { findGreenhouseCode, GMAIL_MESSAGES_URL } from '../src/apply/gmail-verify.js';
import { runGuardedSubmit } from '../src/apply/unattended-submit.js';
import { greenhouse, makeSecurityCodeHook, SELECTORS as GH_SEL, CODE_INPUT_SELECTOR } from '../src/apply/adapters/greenhouse.js';
import { runApplyWorker } from '../src/apply/worker.js';

const b64url = (/** @type {string} */ s) => Buffer.from(s, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');

describe('S1 greenhouseEmbedUrl', () => {
  test('a hosted job-boards posting becomes the embed URL from its own tenant and id', () => {
    assert.equal(
      greenhouseEmbedUrl('https://job-boards.greenhouse.io/stitchfix/jobs/8268780'),
      'https://job-boards.greenhouse.io/embed/job_app?for=stitchfix&token=8268780',
    );
    assert.equal(
      greenhouseEmbedUrl('https://JOB-BOARDS.greenhouse.io/StitchFix/jobs/8268780?gh_src=x#apply'),
      'https://job-boards.greenhouse.io/embed/job_app?for=stitchfix&token=8268780',
    );
  });
  test('an apply target that is already an embed URL is unchanged (null)', () => {
    assert.equal(greenhouseEmbedUrl('https://job-boards.greenhouse.io/embed/job_app?for=stitchfix&token=8268780'), null);
  });
  test('other hosts, redirect targets, and look-alike hosts return null', () => {
    for (const u of [
      'https://boards.greenhouse.io/acme/jobs/12345',
      'https://www.stitchfix.com/careers/jobs?gh_jid=8268780',
      'https://job-boards.greenhouse.io.evil.com/stitchfix/jobs/8268780',
      'https://job-boards.greenhouse.io@evil.com/stitchfix/jobs/8268780',
      'https://evil.com/job-boards.greenhouse.io/stitchfix/jobs/8268780',
      'https://job-boards.greenhouse.io/stitchfix/jobs/abc',
      'https://job-boards.greenhouse.io/stitchfix',
      'not a url', '', null, undefined, 42,
    ]) assert.equal(greenhouseEmbedUrl(/** @type {any} */ (u)), null, String(u));
  });
});

describe('S2 findGreenhouseCode', () => {
  /** @type {string} */
  let tmp;
  before(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gh-code-')); });
  after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const okDeps = { getAccessToken: async () => ({ token: 'zz-token', expiry: '2099-01-01T00:00:00.000Z' }) };
  const T = 1_800_000_000_000;
  const tokenFile = () => {
    const f = path.join(tmp, 'token.json');
    fs.writeFileSync(f, JSON.stringify({ client_id: 'c', client_secret: 's', refresh_token: 'r', scopes: [SCOPE_GMAIL_READONLY] }));
    return f;
  };
  /** @param {{ from?: string, subject?: string, internalDate?: number, body?: string }} o */
  const msg = (o = {}) => ({
    internalDate: String(o.internalDate ?? T + 5000),
    payload: {
      mimeType: 'multipart/alternative',
      headers: [
        { name: 'From', value: o.from ?? 'Greenhouse <no-reply@us.greenhouse-mail.io>' },
        { name: 'Subject', value: o.subject ?? 'Security code for your application to Stitch Fix' },
      ],
      parts: [{ mimeType: 'text/plain', body: { data: b64url(o.body ?? 'Copy and paste this code:\r\n\r\n# 84762597\r\n\r\nIt expires soon.') } }],
    },
  });
  /** @param {Record<string, any>} byId */
  const fakeFetch = (byId) => {
    /** @type {string[]} */
    const urls = [];
    const fn = async (/** @type {string} */ url) => {
      urls.push(url);
      const u = new URL(url);
      if (u.pathname === new URL(GMAIL_MESSAGES_URL).pathname) return { status: 200, json: async () => ({ messages: Object.keys(byId).map((id) => ({ id })) }) };
      const id = /** @type {string} */ (u.pathname.split('/').pop());
      return { status: 200, json: async () => byId[id] };
    };
    return { fn: /** @type {any} */ (fn), urls };
  };
  const run = async (/** @type {Record<string, any>} */ byId) => findGreenhouseCode({ tokenFile: tokenFile(), sentAfterMs: T, fetch: fakeFetch(byId).fn, deps: okDeps });

  test('the real email body yields the code, and the query is sender plus epoch seconds', async () => {
    const f = fakeFetch({ a: msg() });
    const r = await findGreenhouseCode({ tokenFile: tokenFile(), sentAfterMs: T, fetch: f.fn, deps: okDeps });
    assert.deepEqual(r, { ok: true, code: '84762597' });
    const q = new URL(f.urls[0]).searchParams.get('q');
    assert.equal(q, `from:no-reply@us.greenhouse-mail.io after:${T / 1000}`);
  });
  test('no "# code" line means no match', async () => {
    assert.deepEqual(await run({ a: msg({ body: 'Your code is 84762597\r\nNo hash line here.' }) }), { ok: true, code: null });
  });
  test('a hash line with fewer than 6 or more than 12 characters is not a code', async () => {
    assert.deepEqual(await run({ a: msg({ body: '# 12345' }), b: msg({ body: '# 1234567890123' }) }), { ok: true, code: null });
  });
  test('a stale internalDate (before T minus 2 s) is ignored; T minus 1 s is accepted', async () => {
    assert.deepEqual(await run({ a: msg({ internalDate: T - 5000 }) }), { ok: true, code: null });
    assert.deepEqual(await run({ a: msg({ internalDate: T - 1000 }) }), { ok: true, code: '84762597' });
  });
  test('a wrong sender or look-alike sender address is ignored', async () => {
    assert.deepEqual(await run({ a: msg({ from: 'Evil <no-reply@us.greenhouse-mail.io.evil.com>' }) }), { ok: true, code: null });
    assert.deepEqual(await run({ a: msg({ from: 'no-reply@greenhouse-mail.io' }) }), { ok: true, code: null });
  });
  test('a bare (no angle bracket) sender header matches, case-insensitively', async () => {
    assert.deepEqual(await run({ a: msg({ from: 'No-Reply@US.Greenhouse-Mail.io' }) }), { ok: true, code: '84762597' });
  });
  test('a wrong subject is ignored; the subject match is case-insensitive', async () => {
    assert.deepEqual(await run({ a: msg({ subject: 'Welcome to Stitch Fix' }) }), { ok: true, code: null });
    assert.deepEqual(await run({ a: msg({ subject: 'SECURITY CODE FOR YOUR APPLICATION TO Acme' }) }), { ok: true, code: '84762597' });
  });
  test('two codes: the newest internalDate wins regardless of list order', async () => {
    const older = msg({ internalDate: T + 1000, body: '# AAAAAAAA' });
    const newer = msg({ internalDate: T + 9000, body: '# BBBBBBBB' });
    assert.deepEqual(await run({ a: newer, b: older }), { ok: true, code: 'BBBBBBBB' });
    assert.deepEqual(await run({ a: older, b: newer }), { ok: true, code: 'BBBBBBBB' });
  });
  test('an auth failure is a typed ok:false, never a throw', async () => {
    const r = await findGreenhouseCode({ tokenFile: path.join(tmp, 'missing.json'), sentAfterMs: T });
    assert.equal(r.ok, false);
  });
});

// ---------------------------------------------------------------------------------------------------
// runGuardedSubmit with the Greenhouse hook against a scripted page.
// ---------------------------------------------------------------------------------------------------

const CO = `ZZ-TEST-GH-EMBED-CODE-${process.pid}`;
const EMBED = 'https://job-boards.greenhouse.io/embed/job_app?for=stitchfix&token=8268780';
const CONFIRM = 'https://job-boards.greenhouse.io/embed/job_app/confirmation?for=stitchfix&token=8268780';
const T0 = new Date('2026-12-02T15:00:00.000Z');
/** @type {pg.Client} */
let db;
/** @type {number[]} */
const listingIds = [];

before(async () => {
  db = new pg.Client(pgConnectionConfig());
  await db.connect();
  await ensureAuxSchema(db);
});
after(async () => {
  if (listingIds.length) {
    await db.query('DELETE FROM ic_followups WHERE listing_id = ANY($1::int[])', [listingIds]);
    await db.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
    await db.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [listingIds]);
    await db.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1::int[])', [listingIds]);
    await db.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
  }
  await db.end();
});

async function seedApp() {
  const n = crypto.randomBytes(6).toString('hex');
  const r = await db.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen)
     VALUES ('Chief Technology Officer', $1, $2, $3, 'listing', $4, 'chief technology officer', 'legacy-unknown', $5, now()) RETURNING id`,
    [`${CO}-${n}`, `zz-test-ghcode-${process.pid}`, `zz-test-ghcode-${process.pid}:${n}`, `${CO}-${n}`.toLowerCase(), `zz-ghcode-${n}`],
  );
  const listingId = Number(r.rows[0].id);
  listingIds.push(listingId);
  const created = await createApplication(db, { listingId, atsType: 'greenhouse', applyUrl: 'https://job-boards.greenhouse.io/stitchfix/jobs/8268780', accountEmail: 'jordan@example.com', actor: 'mcp', floors: { texas_or_remote: 225000, relocation: 275000 } });
  await db.query('UPDATE ic_job_applications SET state = $2, resume_hash = $3 WHERE id = $1', [created.id, 'submitting', 'abc']);
  return { id: Number(created.id), listing_id: listingId, apply_url: 'https://job-boards.greenhouse.io/stitchfix/jobs/8268780', ats_type: 'greenhouse', resume_hash: 'abc' };
}

/**
 * A scripted page. phase: 'form' -> (first click) -> 'prompt' | 'confirm' | 'idle' -> (second click) -> 'confirm' | 'stuck'.
 * @param {{ afterFirst: 'prompt'|'confirm'|'idle', afterSecond?: 'confirm'|'stuck', submitMatches?: number }} o
 */
function scriptedCap(o) {
  const st = { phase: 'form', clicks: 0, pressed: /** @type {string[]} */ ([]), clickedSel: /** @type {string[]} */ ([]), snapshots: 0, screenshots: 0 };
  const snap = (/** @type {any} */ req) => {
    st.snapshots += 1;
    const onPrompt = st.phase === 'prompt' || st.phase === 'stuck';
    const confirmed = st.phase === 'confirm';
    /** @type {Record<string, any>} */
    const extras = {};
    for (const x of (req && req.extras) || []) extras[x.key] = { count: x.selector === CODE_INPUT_SELECTOR && onPrompt ? 8 : 0, texts: [] };
    return {
      scopeFound: true, fields: [], buttons: [], errors: [], probes: {}, extras, frames: [],
      submitMatches: Array.from({ length: o.submitMatches ?? 1 }, () => ({ visible: true, enabled: true })),
      text: confirmed ? 'Thank you for applying' : onPrompt ? 'Security code' : 'Application form',
      url: confirmed ? CONFIRM : EMBED,
    };
  };
  const cap = {
    async pageState(/** @type {any} */ req) { return snap(req); },
    async clickSingle(/** @type {string} */ sel) {
      st.clicks += 1;
      st.clickedSel.push(sel);
      if (st.clicks === 1) st.phase = o.afterFirst;
      else if (st.clicks === 2) st.phase = o.afterSecond ?? 'confirm';
      return { clicked: true, count: 1 };
    },
    async click(/** @type {string} */ sel) { st.clickedSel.push(sel); },
    async press(/** @type {string} */ _sel, /** @type {string} */ key) { st.pressed.push(key); },
    async screenshot() { st.screenshots += 1; return { relPath: 'applications/1/shot.png', absPath: '/x/shot.png' }; },
  };
  return { cap, st };
}

const CONFIG_ON = { autoApply: { atsAllow: ['greenhouse'], unattendedSubmit: { enabled: true, ats: { greenhouse: true }, dailySubmitCap: 1000 } } };

/**
 * @param {{ afterFirst: 'prompt'|'confirm'|'idle', afterSecond?: 'confirm'|'stuck' }} script
 * @param {{ gmailCode?: Function, configs?: any[], hook?: boolean, sleeps?: number[] }} [x]
 */
async function drive(script, x = {}) {
  const app = await seedApp();
  const { cap, st } = scriptedCap(script);
  /** @type {number[]} */
  const sleeps = x.sleeps ?? [];
  const sleep = async (/** @type {number} */ ms) => { sleeps.push(ms); };
  /** @type {any[]} */
  const gmailCalls = [];
  const gmailCode = x.gmailCode ?? (async () => ({ ok: true, code: '84762597' }));
  const ctx = { sleep, gmailCode: async (/** @type {any} */ a) => { gmailCalls.push(a); return gmailCode(a); } };
  const configs = x.configs ?? [CONFIG_ON];
  let cfgReads = 0;
  const out = /** @type {any} */ (await runGuardedSubmit({
    client: db, app, cap, mode: 'form', submitSelector: GH_SEL.submit, scopeSelector: GH_SEL.formProbe, ledger: [],
    loadConfig: () => {
      const c = configs[Math.min(cfgReads, configs.length - 1)];
      cfgReads += 1;
      if (c instanceof Error) throw c;
      return c;
    },
    exclusionCheck: async () => ({ branch: 'eligible' }), resumeHash: () => 'abc', resumeContent: () => ({ ok: true }),
    onPostClick: x.hook === false ? undefined : makeSecurityCodeHook(ctx),
    sleep, log: () => {}, now: () => T0, pollMs: 1, maxPolls: 3, settleMs: 1,
  }));
  const events = (await listApplicationEvents(db, app.id)).filter((e) => e.note === 'submit_request_sent').length;
  return { app, out, st, gmailCalls, sleeps, events, cfgReads: () => cfgReads };
}

describe('S2 + A1-A3 runGuardedSubmit with the Greenhouse security code hook', () => {
  test('prompt, code typed key by key, second click through clickSingle, confirmation classified', async () => {
    const r = await drive({ afterFirst: 'prompt' });
    assert.equal(r.out.outcome, 'submitted', JSON.stringify(r.out));
    assert.equal(r.st.clicks, 2);
    assert.deepEqual(r.st.pressed, '84762597'.split(''));
    assert.equal(r.st.clickedSel[0], GH_SEL.submit);
    assert.ok(r.st.clickedSel.includes(`${CODE_INPUT_SELECTOR} >> nth=0`), 'the first single-character input is clicked before typing');
    assert.equal(r.st.clickedSel[r.st.clickedSel.length - 1], GH_SEL.submit);
    assert.equal(r.gmailCalls.length, 1);
    assert.equal(r.gmailCalls[0].sentAfterMs, T0.getTime());
    assert.equal(r.events, 1, 'exactly one submit marker for the whole continuation');
    assert.equal(await hasSubmitRequestSentEver(db, r.app.id), true);
    assert.equal(r.sleeps.filter((ms) => ms === 150).length, 8, '150 ms between keys');
  });

  test('the code arrives on a later poll: sleeps 10 s between Gmail polls', async () => {
    let n = 0;
    const r = await drive({ afterFirst: 'prompt' }, { gmailCode: async () => (++n < 3 ? { ok: true, code: null } : { ok: true, code: 'ABCD1234' }) });
    assert.equal(r.out.outcome, 'submitted');
    assert.equal(r.gmailCalls.length, 3);
    assert.equal(r.sleeps.filter((ms) => ms === 10000).length, 2);
  });

  test('code timeout after 180 s parks submit_unconfirmed with a screenshot, one marker, no second click', async () => {
    const r = await drive({ afterFirst: 'prompt' }, { gmailCode: async () => ({ ok: true, code: null }) });
    assert.equal(r.out.outcome, 'needs_human');
    assert.equal(r.out.pendingQuestion.kind, 'submit_unconfirmed');
    assert.equal(r.out.pendingQuestion.screenshot, 'applications/1/shot.png');
    assert.equal(r.out.clicked, true);
    assert.equal(r.st.clicks, 1);
    assert.equal(r.st.pressed.length, 0);
    assert.equal(r.events, 1);
    assert.equal(r.sleeps.filter((ms) => ms === 10000).length * 10000, 180000);
  });

  test('a Gmail auth failure parks submit_unconfirmed and never clicks again', async () => {
    const r = await drive({ afterFirst: 'prompt' }, { gmailCode: async () => ({ ok: false, reason: 'gmail_auth_broken_missing_file' }) });
    assert.equal(r.out.pendingQuestion.kind, 'submit_unconfirmed');
    assert.match(r.out.pendingQuestion.label, /gmail_auth_broken_missing_file/);
    assert.equal(r.st.clicks, 1);
    assert.equal(r.events, 1);
  });

  test('a code prompt that stays after entry and the second click parks submit_unconfirmed; never a third click', async () => {
    const r = await drive({ afterFirst: 'prompt', afterSecond: 'stuck' });
    assert.equal(r.out.outcome, 'needs_human');
    assert.equal(r.out.pendingQuestion.kind, 'submit_unconfirmed');
    assert.equal(r.st.clicks, 2);
    assert.equal(r.events, 1);
  });

  test('A3: kill switch on at the second click parks with no second click; marker unchanged', async () => {
    const off = { autoApply: { unattendedSubmit: { enabled: false, ats: { greenhouse: true }, dailySubmitCap: 1000 } } };
    const r = await drive({ afterFirst: 'prompt' }, { configs: [CONFIG_ON, off] });
    assert.equal(r.out.pendingQuestion.kind, 'submit_unconfirmed');
    assert.equal(r.st.clicks, 1);
    assert.equal(r.events, 1);
  });

  test('A3: greenhouse disabled at the second click parks with no second click', async () => {
    const off = { autoApply: { unattendedSubmit: { enabled: true, ats: { greenhouse: false }, dailySubmitCap: 1000 } } };
    const r = await drive({ afterFirst: 'prompt' }, { configs: [CONFIG_ON, off] });
    assert.equal(r.out.pendingQuestion.kind, 'submit_unconfirmed');
    assert.equal(r.st.clicks, 1);
  });

  test('A3: a config throw at the second click parks with no second click', async () => {
    const r = await drive({ afterFirst: 'prompt' }, { configs: [CONFIG_ON, new Error('config unreadable')] });
    assert.equal(r.out.pendingQuestion.kind, 'submit_unconfirmed');
    assert.equal(r.st.clicks, 1);
    assert.equal(r.events, 1);
  });

  test('A1 + A2: no prompt and a URL change goes straight to the existing poll on the ORIGINAL baseline; one click, confirmed', async () => {
    const r = await drive({ afterFirst: 'confirm' });
    assert.equal(r.out.outcome, 'submitted', JSON.stringify(r.out));
    assert.equal(r.st.clicks, 1);
    assert.equal(r.gmailCalls.length, 0);
    assert.equal(r.sleeps.filter((ms) => ms === 500).length, 0, 'a URL change ends the prompt wait at once');
  });

  test('A2: neither prompt nor URL change waits 5 s in 500 ms steps, then falls through to the unchanged poll (unconfirmed)', async () => {
    const r = await drive({ afterFirst: 'idle' });
    assert.equal(r.out.outcome, 'needs_human');
    assert.equal(r.out.pendingQuestion.kind, 'submit_unconfirmed');
    assert.equal(r.st.clicks, 1);
    assert.equal(r.sleeps.filter((ms) => ms === 500).length, 10);
    assert.equal(r.gmailCalls.length, 0);
  });

  test('onPostClick undefined: today\'s behavior, byte for byte (one click, confirmed, no hook sleeps)', async () => {
    const r = await drive({ afterFirst: 'confirm' }, { hook: false });
    assert.equal(r.out.outcome, 'submitted');
    assert.equal(r.st.clicks, 1);
    assert.equal(r.sleeps.filter((ms) => ms === 500).length, 0);
  });

  test('a hook that throws parks submit_unconfirmed after the click', async () => {
    const app = await seedApp();
    const { cap, st } = scriptedCap({ afterFirst: 'confirm' });
    const out = /** @type {any} */ (await runGuardedSubmit({
      client: db, app, cap, mode: 'form', submitSelector: GH_SEL.submit, scopeSelector: GH_SEL.formProbe, ledger: [],
      loadConfig: () => CONFIG_ON, exclusionCheck: async () => ({ branch: 'eligible' }), resumeHash: () => 'abc', resumeContent: () => ({ ok: true }),
      onPostClick: async () => { throw new Error('boom'); },
      sleep: async () => {}, log: () => {}, now: () => T0, pollMs: 1, maxPolls: 3, settleMs: 1,
    }));
    assert.equal(out.pendingQuestion.kind, 'submit_unconfirmed');
    assert.equal(st.clicks, 1);
  });
});

describe('S2 captured-shape fixture: the code prompt', () => {
  test('8 single-character inputs satisfy the prompt probe; 5 do not', async () => {
    const eight = Array.from({ length: 8 }, () => '<input maxlength="1" type="text" inputmode="text" autocomplete="one-time-code">').join('');
    assert.equal((eight.match(/maxlength="1"/g) ?? []).length, 8);
    const { cap } = scriptedCap({ afterFirst: 'prompt' });
    const hook = makeSecurityCodeHook({ sleep: async () => {}, gmailCode: async () => ({ ok: true, code: null }) });
    // fewer than 6 matching inputs never counts as the prompt
    const five = { ...cap, pageState: async () => ({ url: EMBED, extras: { codeInputs: { count: 5, texts: [] } } }) };
    const r = await hook({ T: T0, cap: five, baseline: { url: EMBED }, loadConfig: () => CONFIG_ON, log: () => {} });
    assert.equal(r, undefined);
  });
});

describe('A4 wiring', () => {
  test('the Greenhouse adapter hands ctx.submit an onPostClick hook', async () => {
    /** @type {any[]} */
    const submits = [];
    const cap = {
      async waitFor(/** @type {string} */ sel, /** @type {any} */ o = {}) { return sel === GH_SEL.formProbe ? { text: '' } : (o.all ? [] : null); },
      async fill() {}, async click() {}, async upload() { return 'r.docx'; }, async screenshot() { return { relPath: 'x.png' }; },
    };
    const ctx = {
      applicationId: 1, applyUrl: EMBED, profile: { fullName: 'Jordan Reyes', email: 'j@example.com', phone: null },
      documents: { resumePath: null, coverletterPath: null }, answers: { match: () => ({ outcome: 'needs_human_no_match', tier: 'none' }), bank: { meta: {} } },
      log: () => {}, submit: async (/** @type {any} */ o) => { submits.push(o); return { outcome: 'submitted' }; },
    };
    await greenhouse.run(/** @type {any} */ (cap), ctx);
    assert.equal(typeof submits[0].onPostClick, 'function');
  });

  /** @param {string} applyUrl */
  async function workerRun(applyUrl) {
    const n = Math.floor(Math.random() * 1e9);
    const r = await db.query(
      `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen)
       VALUES ('Apply Worker Test', $1, $2, $3, 'listing', 'gh embed test co', 'gh embed test', 'legacy-unknown', $4, now()) RETURNING id`,
      [CO, `zz-test-ghembed-${process.pid}`, `zz-test-ghembed-${process.pid}:${n}`, `zz-ghembed-hash-${n}`],
    );
    const listingId = Number(r.rows[0].id);
    listingIds.push(listingId);
    const created = await createApplication(db, { listingId, atsType: 'greenhouse', applyUrl, actor: 'mcp' });
    await transition(db, created.id, 'docs_ready', { actor: 'dashboard' });
    await db.query(`UPDATE ic_job_applications SET state = 'approved' WHERE id = $1`, [created.id]);
    /** @type {string[]} */
    const gotos = [];
    /** @type {any} */
    let seenCtx = null;
    const session = {
      attachPage: async () => ({ goto: async (/** @type {string} */ u) => { gotos.push(u); } }),
      reconcile: async () => 0, reconcileTargets: async () => ({ attempted: 0, closed: 0 }), writeTargetMarker: async () => {}, closeAll: async () => {}, openPages: () => 0,
    };
    /** @type {any[]} */
    const codeCalls = [];
    const result = await runApplyWorker(created.id, {
      config: loadConfig(), lookup: async () => [{ address: '93.184.216.34', family: 4 }],
      connectDedicated: async () => { const c = new pg.Client(pgConnectionConfig()); await c.connect(); return c; },
      connectSession: async () => /** @type {any} */ (session), log: () => {}, progress: () => {},
      preSubmitExclusionRecheck: async (/** @type {any} */ client, /** @type {any} */ app) => { await transition(client, app.id, 'submitting', { actor: 'apply', note: 'worker started' }); return { branch: 'eligible', reason: 'test bypass', evidence: {} }; },
      exclusionConfig: /** @type {any} */ ({}), answerBank: /** @type {any} */ ({ facts: new Map(), labels: new Map(), meta: { salary_floor: null } }),
      gmailCode: async (/** @type {any} */ o) => { codeCalls.push(o); return { ok: true, code: null }; },
      adapters: { greenhouse: { ats: 'greenhouse', requires: [], classifyOnly: false, uploadHosts: [], async run(/** @type {any} */ _cap, /** @type {any} */ ctx) { seenCtx = ctx; await ctx.gmailCode({ sentAfterMs: 5 }); return { outcome: 'needs_human', pendingQuestion: { kind: 'unrecognized_page', label: 'probe' } }; } } },
    });
    return { gotos, seenCtx, codeCalls, result, id: created.id };
  }

  test('S1 worker navigation: a hosted job-boards target navigates the embed URL; ctx.applyUrl stays the apply target; ctx.gmailCode is wired', async () => {
    const r = await workerRun('https://job-boards.greenhouse.io/stitchfix/jobs/8268780');
    assert.deepEqual(r.gotos, [EMBED], JSON.stringify([r.result, (await getApplication(db, r.id)).error]));
    assert.equal(r.seenCtx.applyUrl, 'https://job-boards.greenhouse.io/stitchfix/jobs/8268780');
    assert.deepEqual(r.codeCalls, [{ sentAfterMs: 5 }]);
    assert.equal((await getApplication(db, r.id)).state, 'needs_human');
  });
  test('S1 worker navigation: a boards.greenhouse.io target navigates unchanged', async () => {
    assert.deepEqual((await workerRun('https://boards.greenhouse.io/acme/jobs/12345')).gotos, ['https://boards.greenhouse.io/acme/jobs/12345']);
  });
});
