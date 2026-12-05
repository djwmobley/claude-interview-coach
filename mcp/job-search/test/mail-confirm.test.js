// @ts-check
/**
 * src/apply/mail-confirm.js (apply pipeline slice 7 plus auto-recorded rejections): DB-backed orchestration --
 * candidate pools, matching, ambiguity handling, rejection marking, idempotency, and the 5-day-nudge completion.
 * Runs against the real test DB, matching test/applications.test.js's own conventions: rows carry a
 * `ZZ-TEST-MAILCONFIRM-<pid>` company so cleanup finds everything this file created. Gmail itself is
 * ALWAYS a fake fetch injected via `fetch:` -- no live Gmail access, no browser, no PowerShell.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import { SCOPE_GMAIL_READONLY } from '../src/core/google.js';
import { runMailConfirm, GMAIL_MESSAGES_URL, matchRejection, buildRejectionMail, loadRejectionContext } from '../src/apply/mail-confirm.js';
import { classifyApplicationMail } from '../src/apply/mail-classifier.js';
import { APPLY_NUDGE_PREFIX } from '../src/core/applications.js';
import { recordEvent } from '../src/core/events.js';
import { collectRejections, rejectionLines, rejectionHtml, renderReportText, renderReportHtml, renderReportMarkdown, buildReportSubject, escapeHtml } from '../src/core/report.js';

const CO = `ZZ-TEST-MAILCONFIRM-${process.pid}`;
/** @type {pg.Client} */
let client;
/** A SEPARATE connection: verifying "nothing persisted after ROLLBACK" through an independent session. */
/** @type {pg.Client} */
let verifyClient;
/** @type {number[]} */
const listingIds = [];
/** @type {string} */
let tmp = '';

before(async () => {
  client = new pg.Client(pgConnectionConfig());
  await client.connect();
  await ensureAuxSchema(client);
  verifyClient = new pg.Client(pgConnectionConfig());
  await verifyClient.connect();
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mail-confirm-'));
  await cleanup();
});

after(async () => {
  await cleanup();
  await client.end();
  await verifyClient.end();
  fs.rmSync(tmp, { recursive: true, force: true });
});

async function cleanup() {
  const ids = (await client.query('SELECT id FROM ic_job_listings WHERE company = $1', [CO])).rows.map((r) => Number(r.id));
  for (const id of ids) if (!listingIds.includes(id)) listingIds.push(id);
  await client.query(`DELETE FROM ic_gmail_processed_messages WHERE message_id LIKE 'rj-%'`);
  if (listingIds.length === 0) return;
  await client.query('DELETE FROM ic_gmail_processed_messages WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[])) OR listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_followups WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
  await client.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_review_queue WHERE candidate_id = ANY($1::int[])', [listingIds]);
  await client.query('UPDATE ic_job_listings SET duplicate_of = NULL WHERE id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
  listingIds.length = 0;
}

/** @param {{ title?: string, companyNorm?: string, applyUrl?: string|null, status?: string|null }} o */
async function insertListing(o = {}) {
  const n = Math.floor(Math.random() * 1e9);
  const r = await client.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen, status)
     VALUES ($1, $2, $3, $4, 'listing', $5, 'mail confirm test', 'legacy-unknown', $6, now(), $7) RETURNING id`,
    // The default companyNorm is a value no other test matches against, so a default listing never turns another
    // test's candidate pool ambiguous (every seeded row lives for the whole file).
    [o.title ?? 'Mail Confirm Test', CO, `zz-test-mailconfirm-${process.pid}`, `zz-test-mailconfirm-${process.pid}:${n}`, o.companyNorm ?? 'zz-unused-default-co', `zz-mailconfirm-hash-${n}`, o.status ?? 'applied'],
  );
  const id = Number(r.rows[0].id);
  listingIds.push(id);
  return id;
}

/** @param {number} listingId @param {{ state?: string, applyUrl?: string|null }} o */
async function insertApplication(listingId, o = {}) {
  const r = await client.query(
    `INSERT INTO ic_job_applications (listing_id, state, apply_url, submitted_at) VALUES ($1, $2, $3, now()) RETURNING id`,
    [listingId, o.state ?? 'submitted', o.applyUrl ?? null],
  );
  return Number(r.rows[0].id);
}

/** The listing's first change to applied, `daysAgo` days back. @param {number} listingId @param {number} [daysAgo] */
async function markAppliedEvent(listingId, daysAgo = 2) {
  await recordEvent(client, { listingId, kind: 'status', fromStatus: 'new', toStatus: 'applied', actor: 'cli', at: new Date(Date.now() - daysAgo * 86400000) });
}

/** @param {number} applicationId @param {number} listingId */
async function insertNudge(applicationId, listingId) {
  await client.query(
    `INSERT INTO ic_followups (contact, listing_id, due_at, channel, action, notify, status, created_from)
     VALUES ('Acme Corp', $1, now() + interval '5 days', 'other', 'Check application status', ARRAY['email'], 'open', $2)`,
    [listingId, `${APPLY_NUDGE_PREFIX}${applicationId}`],
  );
}

const okDeps = { getAccessToken: async () => ({ token: 'zz-access-token', expiry: '2099-01-01T00:00:00.000Z' }) };

function b64url(text) {
  return Buffer.from(text, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * @param {{ id: string, subject: string, text?: string, html?: string, from?: string }[]} messages
 * @param {{ onGet?: (id: string) => Promise<void> }} [hooks]
 */
function fakeFetch(messages, hooks = {}) {
  const byId = new Map(messages.map((m) => [m.id, m]));
  const fn = async (/** @type {string} */ url) => {
    const u = new URL(url);
    if (u.pathname === new URL(GMAIL_MESSAGES_URL).pathname) {
      return { status: 200, json: async () => ({ messages: messages.map((m) => ({ id: m.id })) }) };
    }
    const id = u.pathname.split('/').pop();
    const m = id ? byId.get(id) : undefined;
    if (!m) return { status: 404, json: async () => ({}) };
    if (hooks.onGet) await hooks.onGet(m.id);
    const parts = m.html && !m.text
      ? { mimeType: 'text/html', body: { data: b64url(m.html) } }
      : { mimeType: 'text/plain', body: { data: b64url(m.text ?? '') } };
    return {
      status: 200,
      json: async () => ({
        internalDate: String(Date.now()),
        payload: { headers: [{ name: 'Subject', value: m.subject }, { name: 'From', value: m.from ?? 'ATS <noreply@ats.example.com>' }], ...parts },
      }),
    };
  };
  return fn;
}

function writeToken(name, fields = {}) {
  const file = path.join(tmp, name);
  fs.writeFileSync(file, JSON.stringify({ client_id: 'zz-cid', client_secret: 'zz-secret', refresh_token: 'zz-rt', scopes: [SCOPE_GMAIL_READONLY], ...fields }));
  return file;
}

/** @param {string} name @param {any[]} msgs @param {any} [extra] */
async function run(name, msgs, extra = {}) {
  return runMailConfirm({ client, tokenFile: writeToken(`${name}.json`), fetch: fakeFetch(msgs, extra.hooks), deps: okDeps, ...extra.opts });
}

const REJECT_TEXT = 'Unfortunately, we have decided to move forward with other candidates.';

describe('runMailConfirm: early exits', () => {
  test('zero candidate applications -> ok:true, code 0, reason no_candidates, no Gmail call attempted', async () => {
    // Runs first, immediately after before()'s cleanup(), so every candidate pool is empty.
    let called = false;
    const r = await runMailConfirm({ client, tokenFile: writeToken('unused.json'), fetch: async () => { called = true; return { status: 200, json: async () => ({}) }; }, deps: okDeps });
    assert.equal(r.candidates, 0);
    assert.equal(r.ok, true);
    assert.equal(r.code, 0);
    assert.equal(r.reason, 'no_candidates');
    assert.equal(called, false);
  });

  test('no token file configured -> ok:false, code 1, google_auth_state no_token_file', async () => {
    const listingId = await insertListing();
    await insertApplication(listingId);
    const r = await runMailConfirm({ client, tokenFile: '', deps: okDeps });
    assert.equal(r.ok, false);
    assert.equal(r.code, 1);
    assert.equal(r.google_auth_state, 'no_token_file');
  });

  test('token file missing the gmailRead scope -> ok:false, google_auth_state carries broken_missing_scopes', async () => {
    const listingId = await insertListing();
    await insertApplication(listingId);
    const file = writeToken('no-scope.json', { scopes: [] });
    const r = await runMailConfirm({ client, tokenFile: file, deps: okDeps });
    assert.equal(r.ok, false);
    assert.match(String(r.google_auth_state), /broken_missing_scopes/);
  });
});

describe('runMailConfirm: received -> confirmed (amended decision 1)', () => {
  test('a single matching submitted application confirms, and its 5-day nudge completes', async () => {
    // companyNorm 'acme', not 'acme corp': normalizeCompany('Acme Corp') strips the "Corp" legal suffix, and the
    // classifier runs the same extracted text through the same normalizer, so stored and derived norms agree.
    const listingId = await insertListing({ companyNorm: 'acme' });
    const appId = await insertApplication(listingId, { state: 'submitted' });
    await insertNudge(appId, listingId);
    const fetchFn = fakeFetch([{ id: 'm1', subject: 'Thank you for applying', text: 'Thank you for applying to Acme Corp. We have received your application.' }]);
    const r = await runMailConfirm({ client, tokenFile: writeToken('confirm-happy.json'), fetch: fetchFn, deps: okDeps });
    assert.equal(r.ok, true);
    assert.equal(r.outcomes.confirmed, 1);
    const app = await client.query('SELECT state FROM ic_job_applications WHERE id = $1', [appId]);
    assert.equal(app.rows[0].state, 'confirmed');
    const nudge = await client.query('SELECT status FROM ic_followups WHERE created_from = $1', [`${APPLY_NUDGE_PREFIX}${appId}`]);
    assert.equal(nudge.rows[0].status, 'done');
    const processed = await client.query('SELECT kind, outcome, company_raw, application_id, subject, from_display FROM ic_gmail_processed_messages WHERE message_id = $1', ['m1']);
    assert.equal(processed.rows[0].kind, 'received');
    assert.equal(processed.rows[0].outcome, 'confirmed');
    assert.equal(processed.rows[0].company_raw, 'Acme Corp');
    assert.equal(Number(processed.rows[0].application_id), appId);
    assert.equal(processed.rows[0].subject, 'Thank you for applying');
    assert.equal(processed.rows[0].from_display, 'ATS');
  });

  test('idempotency: re-running with the same message id never reprocesses (amended decision 6)', async () => {
    const listingId = await insertListing({ companyNorm: 'acme' });
    const appId = await insertApplication(listingId, { state: 'submitted' });
    const fetchFn = fakeFetch([{ id: 'm-idem', subject: 'Thank you for applying', text: 'Thank you for applying to Acme Corp. We have received your application.' }]);
    const r1 = await runMailConfirm({ client, tokenFile: writeToken('confirm-idem1.json'), fetch: fetchFn, deps: okDeps });
    assert.equal(r1.outcomes.confirmed, 1);
    const r2 = await runMailConfirm({ client, tokenFile: writeToken('confirm-idem2.json'), fetch: fetchFn, deps: okDeps });
    assert.equal(r2.already_processed, 1);
    assert.deepEqual(r2.outcomes, {});
    const app = await client.query('SELECT state FROM ic_job_applications WHERE id = $1', [appId]);
    assert.equal(app.rows[0].state, 'confirmed');
  });

  test('no company match -> no_match, no state change', async () => {
    const listingId = await insertListing({ companyNorm: 'acme' });
    await insertApplication(listingId, { state: 'submitted' });
    const fetchFn = fakeFetch([{ id: 'm-nomatch', subject: 'Thank you for applying', text: 'Thank you for applying to Totally Unrelated Company. We have received your application.' }]);
    const r = await runMailConfirm({ client, tokenFile: writeToken('confirm-nomatch.json'), fetch: fetchFn, deps: okDeps });
    assert.equal(r.outcomes.no_match, 1);
  });

  test('classifier trap: forwarded "thank you" for a DIFFERENT role at the SAME company is ambiguous, never confirms either application', async () => {
    const listingA = await insertListing({ companyNorm: 'sharedco', title: 'Senior Engineer' });
    const listingB = await insertListing({ companyNorm: 'sharedco', title: 'Product Manager' });
    const appA = await insertApplication(listingA, { state: 'submitted' });
    const appB = await insertApplication(listingB, { state: 'submitted' });
    const fetchFn = fakeFetch([{ id: 'm-ambig-recv', subject: 'Thank you for applying', text: 'Thank you for applying to SharedCo. We have received your application.' }]);
    const r = await runMailConfirm({ client, tokenFile: writeToken('confirm-ambig-recv.json'), fetch: fetchFn, deps: okDeps });
    assert.equal(r.outcomes.ambiguous_received, 1);
    const a = await client.query('SELECT state FROM ic_job_applications WHERE id = $1', [appA]);
    const b = await client.query('SELECT state FROM ic_job_applications WHERE id = $1', [appB]);
    assert.equal(a.rows[0].state, 'submitted');
    assert.equal(b.rows[0].state, 'submitted');
  });

  test('A6: a lost listing is never a received-mail candidate', async () => {
    const listingId = await insertListing({ companyNorm: 'lostrecvco', status: 'lost' });
    const appId = await insertApplication(listingId, { state: 'submitted' });
    const r = await run('lost-recv', [{ id: 'rj-lost-recv', subject: 'Thank you for applying', text: 'Thank you for applying to LostRecvCo. We have received your application.' }]);
    assert.equal(r.outcomes.no_match, 1);
    const app = await client.query('SELECT state FROM ic_job_applications WHERE id = $1', [appId]);
    assert.equal(app.rows[0].state, 'submitted');
  });
});

// ---------------------------------------------------------------------------
// Pure matcher: every classification branch, plus A1-A8.
// ---------------------------------------------------------------------------

/** @param {{ subject?: string, text?: string, html?: string, fromName?: string|null, receivedAt?: Date, companyNorm?: string, kind?: string }} o */
function mailOf(o = {}) {
  const subject = o.subject ?? 'Update on your application';
  const text = o.text ?? '';
  const html = o.html ?? '';
  return buildRejectionMail(
    { subject, text, html, fromName: o.fromName ?? null, receivedAt: o.receivedAt ?? new Date() },
    { company_norm: o.companyNorm ?? '', kind: o.kind ?? 'rejected' },
    `${subject}\n${text}\n${html}`,
  );
}

/** @param {Record<string, any>} o */
function L(o = {}) {
  return { id: 1, company_norm: 'acme', title: 'Chief Technology Officer', status: 'applied', applyUrl: null, appliedAt: new Date(Date.now() - 86400000), ...o };
}

/** @param {any[]} listings @param {{ byCompany?: Record<string, any[]>, universe?: string[] }} [o] */
function ctxOf(listings, o = {}) {
  /** @type {Map<string, any[]>} */
  const byCompany = new Map();
  for (const l of listings) byCompany.set(l.company_norm, [...(byCompany.get(l.company_norm) ?? []), { id: l.id, title: l.title, status: l.status }]);
  for (const [k, v] of Object.entries(o.byCompany ?? {})) byCompany.set(k, v);
  return { listings, byCompany, universe: o.universe ?? listings.map((l) => l.company_norm) };
}

const REJECT = 'Unfortunately, we have decided to move forward with other candidates.';

describe('matchRejection: classification table', () => {
  const cases = [
    { name: 'strong: company in body (multi-token) plus a 3+ token title -> marked', ctx: () => ctxOf([L({ company_norm: 'acme robotics' })]), mail: () => mailOf({ text: `Acme Robotics. Chief Technology Officer role. ${REJECT}` }), want: 'marked', id: 1 },
    { name: 'strong: two strong matches -> ambiguous', ctx: () => ctxOf([L({ id: 1, title: 'Chief Technology Officer' }), L({ id: 2, title: 'Chief Technology Officer EMEA' })]), mail: () => mailOf({ subject: 'Acme update', text: `Chief Technology Officer EMEA. ${REJECT}` }), want: 'ambiguous' },
    { name: 'weak: one applied listing, the only open one at the company -> marked', ctx: () => ctxOf([L()]), mail: () => mailOf({ subject: 'Acme application update', text: REJECT }), want: 'marked', id: 1 },
    { name: 'weak A3: company has another open listing (any status) -> ambiguous', ctx: () => ctxOf([L()], { byCompany: { acme: [{ id: 1, title: 'Chief Technology Officer', status: 'applied' }, { id: 9, title: 'VP Engineering', status: 'new' }] } }), mail: () => mailOf({ subject: 'Acme application update', text: REJECT }), want: 'ambiguous' },
    { name: 'weak A3: a closed sibling listing does not block', ctx: () => ctxOf([L()], { byCompany: { acme: [{ id: 1, title: 'Chief Technology Officer', status: 'applied' }, { id: 9, title: 'VP Engineering Lead', status: 'passed' }] } }), mail: () => mailOf({ subject: 'Acme application update', text: REJECT }), want: 'marked', id: 1 },
    { name: 'weak A3: listing is interviewing, not applied -> ambiguous', ctx: () => ctxOf([L({ status: 'interviewing' })]), mail: () => mailOf({ subject: 'Acme application update', text: REJECT }), want: 'ambiguous' },
    { name: 'weak A3: mail names another listing of the company -> ambiguous', ctx: () => ctxOf([L()], { byCompany: { acme: [{ id: 1, title: 'Chief Technology Officer', status: 'applied' }, { id: 9, title: 'Head of Data Platforms', status: 'dead' }] } }), mail: () => mailOf({ subject: 'Acme application update', text: `Head of Data Platforms. ${REJECT}` }), want: 'ambiguous' },
    { name: 'two companies hit, no strong -> ambiguous', ctx: () => ctxOf([L({ id: 1 }), L({ id: 2 })]), mail: () => mailOf({ subject: 'Acme application update', text: REJECT }), want: 'ambiguous' },
    { name: 'A2: interview wording -> ambiguous even on a strong match', ctx: () => ctxOf([L()]), mail: () => mailOf({ subject: 'Acme', text: `Chief Technology Officer. We must reschedule. ${REJECT}` }), want: 'ambiguous' },
    { name: 'A2: invite wording -> ambiguous', ctx: () => ctxOf([L()]), mail: () => mailOf({ subject: 'Acme', text: `You are invited. ${REJECT}` }), want: 'ambiguous' },
    { name: 'A2: "regret to inform" alone on an interviewing listing -> ambiguous', ctx: () => ctxOf([L({ status: 'interviewing' })]), mail: () => mailOf({ subject: 'Acme', text: 'Chief Technology Officer. We regret to inform you that the process has ended.' }), want: 'ambiguous' },
    { name: 'A2: an explicit rejection on an interviewing listing with a strong match -> marked', ctx: () => ctxOf([L({ status: 'interviewing' })]), mail: () => mailOf({ subject: 'Acme', text: `Chief Technology Officer. ${REJECT}` }), want: 'marked', id: 1 },
    { name: 'A1: single-token company only in the body -> no_match', ctx: () => ctxOf([L()]), mail: () => mailOf({ subject: 'Update on your application', text: `Thanks from the Acme team. ${REJECT}` }), want: 'no_match' },
    { name: 'A1: single-token company in the From display name -> hit', ctx: () => ctxOf([L()]), mail: () => mailOf({ fromName: 'Acme Careers', text: REJECT }), want: 'marked', id: 1 },
    { name: 'A1: single-token company via the extracted company_raw -> hit', ctx: () => ctxOf([L()]), mail: () => mailOf({ companyNorm: 'acme', text: REJECT }), want: 'marked', id: 1 },
    { name: 'A1: accents and punctuation normalize (Cafe vs Cafe with accent)', ctx: () => ctxOf([L({ company_norm: 'cafe central' })]), mail: () => mailOf({ subject: 'Café Central: your application', text: REJECT }), want: 'marked', id: 1 },
    { name: 'A1: company name is a substring of a longer word -> no_match', ctx: () => ctxOf([L({ company_norm: 'acme' })]), mail: () => mailOf({ subject: 'Acmeville update', text: REJECT }), want: 'no_match' },
    { name: 'A1: company norm under 3 characters never matches', ctx: () => ctxOf([L({ company_norm: 'ab' })]), mail: () => mailOf({ subject: 'ab update', text: REJECT }), want: 'no_match' },
    { name: 'A1: an ATS name in the From display never counts as the company', ctx: () => ctxOf([L({ company_norm: 'workday' })]), mail: () => mailOf({ fromName: 'Workday', subject: 'Update on your application', text: REJECT }), want: 'no_match' },
    { name: 'A1: an ATS-named company still matches in the subject', ctx: () => ctxOf([L({ company_norm: 'lever' })]), mail: () => mailOf({ subject: 'Lever application update', text: REJECT }), want: 'marked', id: 1 },
    { name: 'A1: longest phrase wins (Acme Health beats Acme)', ctx: () => ctxOf([L({ id: 1, company_norm: 'acme' })], { universe: ['acme', 'acme health'] }), mail: () => mailOf({ subject: 'Acme Health application update', text: REJECT }), want: 'no_match' },
    { name: 'A1: raw html never matches (company only inside a tag attribute and URL)', ctx: () => ctxOf([L({ company_norm: 'acme robotics' })]), mail: () => mailOf({ html: `<a href="https://x.example/acme-robotics" title="acme robotics">link</a><style>.acme-robotics{}</style><p>${REJECT}</p>` }), want: 'no_match' },
    { name: 'A1: html body text is matched after stripping tags', ctx: () => ctxOf([L({ company_norm: 'acme robotics' })]), mail: () => mailOf({ html: `<p>Acme <b>Robotics</b> says: ${REJECT}</p>` }), want: 'marked', id: 1 },
    { name: 'A4: a 2-token title is not a strong key (falls to the weak path)', ctx: () => ctxOf([L({ title: 'VP Engineering', status: 'interviewing' })]), mail: () => mailOf({ subject: 'Acme', text: `VP Engineering. ${REJECT}` }), want: 'ambiguous' },
    { name: 'A5: no applied event -> no_match', ctx: () => ctxOf([L({ appliedAt: null })]), mail: () => mailOf({ subject: 'Acme update', text: REJECT }), want: 'no_match' },
    { name: 'A5: mail older than the applied event -> no_match', ctx: () => ctxOf([L({ appliedAt: new Date(Date.now() + 86400000) })]), mail: () => mailOf({ subject: 'Acme update', text: REJECT }), want: 'no_match' },
    { name: 'A5: mail with no received time -> no_match', ctx: () => ctxOf([L()]), mail: () => ({ ...mailOf({ subject: 'Acme update', text: REJECT }), receivedAt: null }), want: 'no_match' },
    { name: 'URL veto: an exact ATS URL for another tenant -> no_match', ctx: () => ctxOf([L({ applyUrl: 'https://boards.greenhouse.io/acme/jobs/111' })]), mail: () => mailOf({ subject: 'Acme update', text: `${REJECT} https://boards.greenhouse.io/other/jobs/222` }), want: 'no_match' },
    { name: 'no company anywhere -> no_match', ctx: () => ctxOf([L()]), mail: () => mailOf({ subject: 'Hello', text: REJECT }), want: 'no_match' },
  ];
  for (const c of cases) {
    test(c.name, () => {
      const v = matchRejection(c.ctx(), c.mail());
      assert.equal(v.outcome, c.want, `${c.name}: got ${v.outcome} (${v.reason})`);
      if (c.id !== undefined) assert.equal(v.listing?.id, c.id);
      if (c.want !== 'marked') assert.equal(v.listing, null);
    });
  }
});

describe('mail-classifier: A8 rejection phrases', () => {
  for (const text of [
    'We have decided to move forward with another candidate for this role.',
    'The team has selected another candidate.',
    'We will not be proceeding with your application.',
    'We won’t be proceeding with your candidacy.',
    'We are not proceeding with your application at this time.',
  ]) {
    test(`rejected: ${text}`, () => {
      assert.equal(classifyApplicationMail({ subject: 'Update', text }).kind, 'rejected');
    });
  }
  test('a neutral "another candidate" sentence stays unclassified', () => {
    assert.equal(classifyApplicationMail({ subject: 'Update', text: 'If another candidate withdraws we will contact you.' }).kind, 'unknown');
  });
});

// ---------------------------------------------------------------------------
// Whole-job runs.
// ---------------------------------------------------------------------------

describe('runMailConfirm: auto-recorded rejections', () => {
  test('marked: strong match marks the listing lost, writes the event and notes line, completes the nudge, and records the ledger row', async () => {
    const listingId = await insertListing({ companyNorm: 'rjalpha', title: 'Chief Technology Officer', status: 'applied' });
    await markAppliedEvent(listingId);
    const appId = await insertApplication(listingId, { state: 'submitted' });
    await insertNudge(appId, listingId);
    const r = await run('rj-marked', [{ id: 'rj-marked', subject: 'Update on your RjAlpha application', text: `Chief Technology Officer at RjAlpha. ${REJECT_TEXT}`, from: 'RjAlpha Careers <jobs@rjalpha.example.com>' }]);
    assert.equal(r.outcomes.marked, 1);
    const l = await client.query('SELECT status, notes FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(l.rows[0].status, 'lost');
    assert.match(l.rows[0].notes, /^Rejected by email \d{4}-\d{2}-\d{2}: Update on your RjAlpha application/);
    const ev = await client.query(`SELECT from_status, to_status, note, actor FROM ic_job_events WHERE listing_id = $1 AND to_status = 'lost'`, [listingId]);
    assert.equal(ev.rowCount, 1);
    assert.equal(ev.rows[0].from_status, 'applied');
    assert.equal(ev.rows[0].actor, 'apply');
    const nudge = await client.query('SELECT status FROM ic_followups WHERE created_from = $1', [`${APPLY_NUDGE_PREFIX}${appId}`]);
    assert.equal(nudge.rows[0].status, 'done');
    const led = await client.query('SELECT kind, outcome, listing_id, subject, from_display FROM ic_gmail_processed_messages WHERE message_id = $1', ['rj-marked']);
    assert.equal(led.rows[0].outcome, 'marked');
    assert.equal(Number(led.rows[0].listing_id), listingId);
    assert.equal(led.rows[0].from_display, 'RjAlpha Careers');
    const app = await client.query('SELECT state FROM ic_job_applications WHERE id = $1', [appId]);
    assert.equal(app.rows[0].state, 'submitted', 'the application row itself is not touched');
    const queue = await client.query('SELECT id FROM ic_job_review_queue WHERE candidate_id = $1', [listingId]);
    assert.equal(queue.rowCount, 0, 'a rejection no longer routes to review');
  });

  test('hand-applied listing with no application row is matched (weak path)', async () => {
    const listingId = await insertListing({ companyNorm: 'rjhand', title: 'Head of Digital', status: 'applied' });
    await markAppliedEvent(listingId);
    const r = await run('rj-hand', [{ id: 'rj-hand', subject: 'Your application to RjHand', text: `Thank you for applying to RjHand. ${REJECT_TEXT}` }]);
    assert.equal(r.outcomes.marked, 1);
    const l = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(l.rows[0].status, 'lost');
  });

  test('replay: the same message never marks twice and adds no second event', async () => {
    const listingId = await insertListing({ companyNorm: 'rjreplay', status: 'applied' });
    await markAppliedEvent(listingId);
    const msgs = [{ id: 'rj-replay', subject: 'Your application to RjReplay', text: `Thank you for applying to RjReplay. ${REJECT_TEXT}` }];
    const r1 = await run('rj-replay1', msgs);
    assert.equal(r1.outcomes.marked, 1);
    const r2 = await run('rj-replay2', msgs);
    assert.equal(r2.already_processed, 1);
    assert.deepEqual(r2.outcomes, {});
    const ev = await client.query(`SELECT id FROM ic_job_events WHERE listing_id = $1 AND to_status = 'lost'`, [listingId]);
    assert.equal(ev.rowCount, 1);
  });

  test('a lost listing drops out of the candidate pool: a second rejection mail for it is no_match', async () => {
    const listingId = await insertListing({ companyNorm: 'rjtwice', status: 'applied' });
    await markAppliedEvent(listingId);
    await run('rj-twice1', [{ id: 'rj-twice-a', subject: 'Your application to RjTwice', text: `Thank you for applying to RjTwice. ${REJECT_TEXT}` }]);
    const r = await run('rj-twice2', [{ id: 'rj-twice-b', subject: 'Your application to RjTwice', text: `Thank you for applying to RjTwice. ${REJECT_TEXT}` }]);
    assert.equal(r.outcomes.no_match, 1);
  });

  test('ambiguous: two applied listings at one company, mail names neither title -> no state change, ledger records ambiguous', async () => {
    const a = await insertListing({ companyNorm: 'rjdup', title: 'Chief Technology Officer', status: 'applied' });
    const b = await insertListing({ companyNorm: 'rjdup', title: 'VP of Engineering Platform', status: 'applied' });
    await markAppliedEvent(a);
    await markAppliedEvent(b);
    const r = await run('rj-ambig', [{ id: 'rj-ambig', subject: 'Your application to RjDup', text: `Thank you for applying to RjDup. ${REJECT_TEXT}` }]);
    assert.equal(r.outcomes.ambiguous, 1);
    for (const id of [a, b]) {
      const l = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [id]);
      assert.equal(l.rows[0].status, 'applied');
    }
    const led = await client.query('SELECT outcome, listing_id FROM ic_gmail_processed_messages WHERE message_id = $1', ['rj-ambig']);
    assert.equal(led.rows[0].outcome, 'ambiguous');
    assert.equal(led.rows[0].listing_id, null);
  });

  test('ambiguous: the interview guard stops a rescheduling notice that opens with "we regret to inform you"', async () => {
    const listingId = await insertListing({ companyNorm: 'rjresched', status: 'interviewing' });
    await markAppliedEvent(listingId);
    const r = await run('rj-resched', [{ id: 'rj-resched', subject: 'RjResched interview', text: 'We regret to inform you that Tuesday\'s interview with RjResched must be rescheduled.' }]);
    assert.equal(r.outcomes.ambiguous, 1);
    const l = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(l.rows[0].status, 'interviewing');
  });

  test('no_match: rejection from a company with no candidate listing changes nothing and is recorded', async () => {
    const r = await run('rj-nomatch', [{ id: 'rj-nomatch', subject: 'Your application to Nobody Corp', text: `Thank you for applying to Nobody Corp. ${REJECT_TEXT}` }]);
    assert.equal(r.outcomes.no_match, 1);
  });

  test('applied event after the mail: no_match (A5), listing untouched', async () => {
    const listingId = await insertListing({ companyNorm: 'rjfuture', status: 'applied' });
    await markAppliedEvent(listingId, -1);
    const r = await run('rj-future', [{ id: 'rj-future', subject: 'Your application to RjFuture', text: `Thank you for applying to RjFuture. ${REJECT_TEXT}` }]);
    assert.equal(r.outcomes.no_match, 1);
    const l = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(l.rows[0].status, 'applied');
  });

  test('status race (A7): the listing changes between read and write -> outcome race, listing left alone', async () => {
    const listingId = await insertListing({ companyNorm: 'rjrace', status: 'applied' });
    await markAppliedEvent(listingId);
    const r = await run('rj-race', [{ id: 'rj-race', subject: 'Your application to RjRace', text: `Thank you for applying to RjRace. ${REJECT_TEXT}` }], {
      hooks: { onGet: async () => { await verifyClient.query(`UPDATE ic_job_listings SET status = 'interviewing' WHERE id = $1`, [listingId]); } },
    });
    assert.equal(r.outcomes.race, 1);
    const l = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(l.rows[0].status, 'interviewing');
    const ev = await client.query(`SELECT id FROM ic_job_events WHERE listing_id = $1 AND to_status = 'lost'`, [listingId]);
    assert.equal(ev.rowCount, 0);
    const led = await client.query('SELECT outcome, listing_id FROM ic_gmail_processed_messages WHERE message_id = $1', ['rj-race']);
    assert.equal(led.rows[0].outcome, 'race');
    assert.equal(Number(led.rows[0].listing_id), listingId);
  });

  test('position-closed mail is report-only (A8): never marks lost', async () => {
    const listingId = await insertListing({ companyNorm: 'rjclosed', status: 'applied' });
    await markAppliedEvent(listingId);
    const r = await run('rj-closed', [{ id: 'rj-closed', subject: 'RjClosed update', text: 'The position at RjClosed has been filled and is no longer accepting applications.' }]);
    assert.equal(r.outcomes.closed_report, 1);
    const l = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(l.rows[0].status, 'applied');
  });

  test('unknown mail naming a candidate company in the subject is recorded for the report; one naming none stays plain unknown', async () => {
    const listingId = await insertListing({ companyNorm: 'rjnamed', status: 'applied' });
    await markAppliedEvent(listingId);
    const r = await run('rj-unknown', [
      { id: 'rj-unk-named', subject: 'RjNamed: your application status has changed', text: 'Log in to view details.' },
      { id: 'rj-unk-plain', subject: 'Your application status has changed', text: 'Log in to view details. RjNamed' },
    ]);
    assert.equal(r.outcomes.unknown_named, 1);
    assert.equal(r.outcomes.unknown, 1);
  });

  test('A5: a duplicate listing collapses to its root; a duplicate cycle does not hang the job', async () => {
    const root = await insertListing({ companyNorm: 'rjroot', title: 'Chief Technology Officer', status: 'applied' });
    const dup = await insertListing({ companyNorm: 'rjroot', title: 'Chief Technology Officer', status: 'applied' });
    await client.query('UPDATE ic_job_listings SET duplicate_of = $1 WHERE id = $2', [root, dup]);
    await markAppliedEvent(dup);
    const x = await insertListing({ companyNorm: 'rjcycle', status: 'applied' });
    const y = await insertListing({ companyNorm: 'rjcycle', status: 'applied' });
    await client.query('UPDATE ic_job_listings SET duplicate_of = $1 WHERE id = $2', [y, x]);
    await client.query('UPDATE ic_job_listings SET duplicate_of = $1 WHERE id = $2', [x, y]);
    const ctx = await loadRejectionContext(client);
    const ids = ctx.listings.map((l) => l.id);
    assert.ok(ids.includes(root), 'the root is a candidate');
    assert.ok(!ids.includes(dup), 'the duplicate itself is not a candidate');
    assert.ok(!ids.includes(x) && !ids.includes(y), 'cycle members are excluded without looping');
    const rootRow = ctx.listings.find((l) => l.id === root);
    assert.ok(rootRow?.appliedAt instanceof Date, 'the applied time of the duplicate counts for the root');
    const r = await run('rj-root', [{ id: 'rj-root', subject: 'Your application to RjRoot', text: `Chief Technology Officer. ${REJECT_TEXT}` }]);
    assert.equal(r.outcomes.marked, 1);
    const l = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [root]);
    assert.equal(l.rows[0].status, 'lost');
  });

  test('dry run: after --dry-run + ROLLBACK an independent connection sees no status change, no event, no notes, and no ledger row', async () => {
    const listingId = await insertListing({ companyNorm: 'rjdry', status: 'applied' });
    await markAppliedEvent(listingId);
    const msgs = [{ id: 'rj-dry', subject: 'Your application to RjDry', text: `Thank you for applying to RjDry. ${REJECT_TEXT}` }];
    await client.query('BEGIN');
    try {
      const r = await runMailConfirm({ client, tokenFile: writeToken('rj-dry.json'), fetch: fakeFetch(msgs), deps: okDeps, dryRun: true });
      assert.equal(r.outcomes.marked, 1, 'the rehearsal still reports the decision');
    } finally {
      await client.query('ROLLBACK');
    }
    const l = await verifyClient.query('SELECT status, notes FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(l.rows[0].status, 'applied');
    assert.equal(l.rows[0].notes, null);
    const ev = await verifyClient.query(`SELECT id FROM ic_job_events WHERE listing_id = $1 AND to_status = 'lost'`, [listingId]);
    assert.equal(ev.rowCount, 0);
    const led = await verifyClient.query('SELECT message_id FROM ic_gmail_processed_messages WHERE message_id = $1', ['rj-dry']);
    assert.equal(led.rowCount, 0);
  });
});

describe('Rejections report section', () => {
  test('collectRejections buckets the ledger rows since the cutoff and the renderers show them; an empty section renders nothing', async () => {
    const listingId = await insertListing({ companyNorm: 'rjreport', title: 'Chief Technology Officer', status: 'applied' });
    await markAppliedEvent(listingId);
    await run('rj-report', [
      { id: 'rj-report-m', subject: 'RjReport application update', text: `Chief Technology Officer. ${REJECT_TEXT}`, from: 'RjReport Careers <x@rjreport.example.com>' },
      { id: 'rj-report-n', subject: 'Your application to Nobody Corp', text: `Thank you for applying to Nobody Corp. ${REJECT_TEXT}` },
    ]);
    const rej = await collectRejections(client, new Date(Date.now() - 3600000));
    const mine = rej.marked.filter((x) => x.listingId === listingId);
    assert.equal(mine.length, 1);
    assert.equal(mine[0].company, CO);
    assert.ok(rej.noMatch.some((x) => x.messageId === 'rj-report-n'));
    const none = await collectRejections(client, new Date(Date.now() + 3600000));
    assert.equal(rejectionLines(none).length, 0);
    assert.equal(rejectionHtml(none, escapeHtml).length, 0);
    const lines = rejectionLines(rej);
    assert.equal(lines[0], '== Rejections ==');
    assert.ok(lines.some((l) => l.includes('marked lost')));
    assert.ok(lines.some((l) => l.includes('no matching listing')));
    assert.equal(rejectionLines(rej, { markdown: true })[0], '## Rejections');
    assert.ok(rejectionHtml(rej, escapeHtml).join('').includes('<h3>Rejections</h3>'));
  });

  test('renderers: the section is present when rows exist, escaped in html, and the subject counts marked rejections', () => {
    const rej = { marked: [{ messageId: 'x', subject: 'A <b>subject</b>', from: 'Acme', listingId: 5, title: 'CTO', company: 'Acme', note: null }], ambiguous: [], noMatch: [], closed: [], unknown: [], race: [] };
    const data = /** @type {any} */ ({
      dayKey: '2026-12-05', timezone: 'America/Chicago', runs: [], noScan: false, lockMismatch: null, worstStatus: 'ok', rejections: rej,
      lookAtThese: { rows: [], excludedCount: 0 }, suspectUnclassified: [], homeLocations: { rows: [], excludedCount: 0 },
      reviewQueue: { total: 0, topReasons: [] }, disabledSources: [], latchedSources: [],
    });
    assert.match(renderReportText(data, undefined, undefined, undefined), /== Rejections ==\n\nmarked lost \(1\):\n {2}#5 CTO at Acme: "A <b>subject<\/b>"/);
    assert.match(renderReportMarkdown(data, undefined, undefined, undefined), /## Rejections/);
    const html = renderReportHtml(data, undefined, undefined, undefined);
    assert.ok(html.includes('&lt;b&gt;subject&lt;/b&gt;'));
    assert.ok(!html.includes('<b>subject</b>'));
    assert.match(buildReportSubject(data), /1 rejection recorded/);
    const empty = { ...data, rejections: { marked: [], ambiguous: [], noMatch: [], closed: [], unknown: [], race: [] } };
    assert.ok(!renderReportText(empty, undefined, undefined, undefined).includes('Rejections'));
    assert.doesNotMatch(buildReportSubject(empty), /rejection/);
  });
});

describe('runMailConfirm: unknown mail is a total default branch, never a silent pass-through', () => {
  test('an unrelated/contentless mail is recorded with outcome unknown and changes nothing', async () => {
    const listingId = await insertListing({ companyNorm: 'silentco' });
    await insertApplication(listingId, { state: 'submitted' });
    const fetchFn = fakeFetch([{ id: 'm-unk', subject: 'Your application status has changed', text: 'Your application status has changed. Log in to view details.' }]);
    const r = await runMailConfirm({ client, tokenFile: writeToken('confirm-unk.json'), fetch: fetchFn, deps: okDeps });
    assert.equal(r.outcomes.unknown, 1);
    const processed = await client.query('SELECT kind, outcome, application_id FROM ic_gmail_processed_messages WHERE message_id = $1', ['m-unk']);
    assert.equal(processed.rows[0].kind, 'unknown');
    assert.equal(processed.rows[0].application_id, null);
  });
});

describe('runMailConfirm: URL-veto classifier traps end-to-end', () => {
  test('an exact-confidence URL for a DIFFERENT tenant vetoes an otherwise-plausible company-text match', async () => {
    const listingId = await insertListing({ companyNorm: 'vetoco' });
    await insertApplication(listingId, { state: 'submitted', applyUrl: 'https://boards.greenhouse.io/vetoco/jobs/111' });
    const fetchFn = fakeFetch([{
      id: 'm-veto', subject: 'Thank you for applying',
      text: 'Thank you for applying to VetoCo. We have received your application. Details: https://boards.greenhouse.io/othertenant/jobs/222',
    }]);
    const r = await runMailConfirm({ client, tokenFile: writeToken('confirm-veto.json'), fetch: fetchFn, deps: okDeps });
    assert.equal(r.outcomes.no_match, 1, 'the contradicting URL must veto the company-text match');
  });

  test('a spoofed host (greenhouse.io.example.com) inside the mail body never falsely vetoes a real match', async () => {
    const listingId = await insertListing({ companyNorm: 'spoofco' });
    const appId = await insertApplication(listingId, { state: 'submitted', applyUrl: 'https://boards.greenhouse.io/spoofco/jobs/333' });
    const fetchFn = fakeFetch([{
      id: 'm-spoof', subject: 'Thank you for applying',
      text: 'Thank you for applying to SpoofCo. We have received your application. Tracking: https://boards.greenhouse.io.example.com/spoofco/jobs/333',
    }]);
    const r = await runMailConfirm({ client, tokenFile: writeToken('confirm-spoof.json'), fetch: fetchFn, deps: okDeps });
    assert.equal(r.outcomes.confirmed, 1);
    const app = await client.query('SELECT state FROM ic_job_applications WHERE id = $1', [appId]);
    assert.equal(app.rows[0].state, 'confirmed');
  });
});

describe('runMailConfirm --dry-run: real Postgres rollback contract (received path)', () => {
  // A per-message withTransaction() issued inside bin/confirm.js's outer --dry-run BEGIN once committed that
  // outer transaction early. The dry-run test above covers the rejection path; this covers received -> confirmed,
  // verified through an independent connection.
  test('received path: after --dry-run + ROLLBACK, an independent connection sees no confirmation, no nudge completion, and no ledger row', async () => {
    const listingId = await insertListing({ companyNorm: 'dryacme' });
    const appId = await insertApplication(listingId, { state: 'submitted' });
    await insertNudge(appId, listingId);
    const fetchFn = fakeFetch([{
      id: 'm-dry-recv', subject: 'Thank you for applying',
      text: 'Thank you for applying to DryAcme. We have received your application.',
    }]);

    await client.query('BEGIN');
    try {
      const r = await runMailConfirm({ client, tokenFile: writeToken('confirm-dry-recv.json'), fetch: fetchFn, deps: okDeps, dryRun: true });
      assert.equal(r.outcomes.confirmed, 1);
    } finally {
      await client.query('ROLLBACK');
    }

    const app = await verifyClient.query('SELECT state FROM ic_job_applications WHERE id = $1', [appId]);
    assert.equal(app.rows[0].state, 'submitted', 'application must NOT be confirmed after --dry-run + ROLLBACK');
    const nudge = await verifyClient.query('SELECT status FROM ic_followups WHERE created_from = $1', [`${APPLY_NUDGE_PREFIX}${appId}`]);
    assert.equal(nudge.rows[0].status, 'open', 'the nudge follow-up must NOT be completed');
    const processed = await verifyClient.query('SELECT message_id FROM ic_gmail_processed_messages WHERE message_id = $1', ['m-dry-recv']);
    assert.equal(processed.rowCount, 0, 'no ledger row may exist');
  });
});
