// @ts-check
/**
 * src/core/applications.js (apply pipeline slice 1): the TRANSITIONS state machine, createApplication,
 * transition/resume/retry, onDocumentLinked, markSubmitted, and reconcileStale. Runs against the real
 * test DB (ic_job_applications / ic_job_application_events / ic_job_events), matching the house pattern
 * in test/documents.test.js and test/mark_jobs.test.js: rows carry a `ZZ-TEST-APPLICATIONS-<pid>` company
 * so cleanup can find everything this file created without touching unrelated data.
 */
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import pg from 'pg';
import { pgConnectionConfig } from '../src/core/config.js';
import { ensureAuxSchema } from '../src/core/schema.js';
import {
  TRANSITIONS, APPLICATION_STATES, ATS_TYPES, redraftFailed,
  createApplication, transition, resume, retry, onDocumentLinked, onDocumentLinkedForApplication, markSubmitted, reconcileStale,
  getApplication, getApplicationForListing, approve, listApplicationEvents,
  recordSubmitRequestSent, hasSubmitRequestSentThisAttempt, markAppliedByHand, recordApplicationEvent, APPLY_NUDGE_PREFIX,
} from '../src/core/applications.js';

const CO = `ZZ-TEST-APPLICATIONS-${process.pid}`;
/** @type {pg.Client} */
let client;
/** @type {number[]} */
const listingIds = [];

// review-approvals-list PR fix: company_norm/title_norm are now unique PER LISTING (a random suffix on
// each), never the fixed 'applications test co'/'applications test' literal every call used to share.
// approve() (below) now runs the FULL apply exclusion classifier via checkApplicationBlockers, whose
// already_applied_history/applied_company_other_role branches match company+title GLOBALLY across every
// non-withdrawn application in the test DB -- not scoped to any one describe block's own listingIds. With
// a shared literal, any two of this file's ~40 subtests that both reach a non-withdrawn state would
// collide and make approve() spuriously reject an otherwise-eligible application. Nothing else in this
// file asserts on the literal company_norm/title_norm text (confirmed by search), so this is a safe,
// no-op-elsewhere fix scoped entirely to this shared fixture.
/** @param {Partial<{ status: string|null, locationNorm: string, remoteMode: string|null }>} o */
async function insertListing(o = {}) {
  const n = Math.floor(Math.random() * 1e9);
  const r = await client.query(
    `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, remote_mode, dedup_hash, last_seen, status)
     VALUES ('Applications Test', $1, $2, $3, 'listing', $4, $5, $6, $7, $8, now(), $9) RETURNING id`,
    [
      CO, `zz-test-applications-${process.pid}`, `zz-test-applications-${process.pid}:${n}`,
      `zzapplicationstestco${n}`, `zzapplicationstestrole${n}`,
      o.locationNorm ?? 'legacy-unknown', o.remoteMode ?? null, `zz-applications-hash-${n}`, o.status ?? null,
    ],
  );
  const id = Number(r.rows[0].id);
  listingIds.push(id);
  return id;
}

/** jsonb-typed columns of ic_job_applications that seedApplication's dynamic column list might target. */
const JSONB_COLS = new Set(['pending_question', 'answers']);

/** Seed an application row directly at a given state (bypassing applications.js's own validation --
 * this is DB-level test fixture setup, not a claim that the app layer can reach every state this way). */
async function seedApplication(state = 'drafting', extra = {}) {
  const listingId = await insertListing();
  const cols = ['listing_id', 'state', ...Object.keys(extra)];
  const vals = [listingId, state, ...Object.values(extra)];
  const placeholders = cols.map((c, i) => `$${i + 1}${JSONB_COLS.has(c) ? '::jsonb' : ''}`);
  const r = await client.query(
    `INSERT INTO ic_job_applications (${cols.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING id, listing_id`,
    vals,
  );
  return { id: Number(r.rows[0].id), listingId: Number(r.rows[0].listing_id) };
}

/** @param {number} listingId @param {'resume'|'coverletter'|'cheatsheet'} kind @param {string} relPath */
async function insertDocument(listingId, kind, relPath) {
  const r = await client.query(
    `INSERT INTO ic_job_documents (listing_id, kind, rel_path, actor) VALUES ($1, $2, $3, 'mcp') RETURNING id`,
    [listingId, kind, relPath],
  );
  return Number(r.rows[0].id);
}

async function cleanup() {
  if (listingIds.length === 0) return;
  // Apply pipeline slice 7: markSubmitted()/markAppliedByHand() now also create a followup row
  // (created_from = 'apply-nudge:<id>') for every listing this file's tests submit an application for.
  await client.query('DELETE FROM ic_followups WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_application_events WHERE application_id IN (SELECT id FROM ic_job_applications WHERE listing_id = ANY($1::int[]))', [listingIds]);
  await client.query('DELETE FROM ic_job_applications WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_documents WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_events WHERE listing_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_review_queue WHERE candidate_id = ANY($1::int[])', [listingIds]);
  await client.query('DELETE FROM ic_job_listings WHERE id = ANY($1::int[])', [listingIds]);
  listingIds.length = 0;
}

before(async () => {
  client = new pg.Client(pgConnectionConfig());
  await client.connect();
  await ensureAuxSchema(client);
  await cleanup();
});
after(async () => {
  await cleanup();
  await client.end();
});

describe('TRANSITIONS is frozen and total', () => {
  test('APPLICATION_STATES is a permutation of TRANSITIONS keys with no extras and no omissions', () => {
    assert.deepEqual([...Object.keys(TRANSITIONS)].sort(), [...APPLICATION_STATES].sort());
  });
  test('confirmed and withdrawn are terminal (no outgoing edges)', () => {
    assert.deepEqual(TRANSITIONS.confirmed, []);
    assert.deepEqual(TRANSITIONS.withdrawn, []);
  });
});

describe('createApplication', () => {
  test('creates a row in drafting and records one state event with from_state null', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    assert.equal(app.state, 'drafting');
    assert.equal(app.ats_type, 'unknown');
    assert.equal(app.account_email, 'djwmobley@gmail.com');
    const events = await listApplicationEvents(client, app.id);
    assert.equal(events.length, 1);
    assert.equal(events[0].kind, 'state');
    assert.equal(events[0].from_state, null);
    assert.equal(events[0].to_state, 'drafting');
    assert.equal(events[0].actor, 'mcp');
  });

  test('rejects an unknown ats_type with VALIDATION', async () => {
    const listingId = await insertListing();
    await assert.rejects(createApplication(client, { listingId, atsType: 'bogus-ats' }), /ats_type must be one of/);
  });

  test('a second active application for the same listing is a clean VALIDATION error, not a raw pg error', async () => {
    const listingId = await insertListing();
    await createApplication(client, { listingId });
    await assert.rejects(createApplication(client, { listingId }), (err) => {
      assert.equal(/** @type {any} */ (err).code, 'VALIDATION');
      assert.match(/** @type {Error} */ (err).message, /active application already exists/);
      return true;
    });
  });

  test('a withdrawn application does not block a fresh createApplication for the same listing', async () => {
    const listingId = await insertListing();
    const first = await createApplication(client, { listingId });
    await transition(client, first.id, 'withdrawn', { actor: 'mcp' });
    const second = await createApplication(client, { listingId });
    assert.notEqual(second.id, first.id);
    assert.equal(second.state, 'drafting');
  });

  test('rejects a listing that does not exist with NOT_FOUND', async () => {
    await assert.rejects(createApplication(client, { listingId: 999999999 }), (err) => {
      assert.equal(/** @type {any} */ (err).code, 'NOT_FOUND');
      return true;
    });
  });
});

describe('sql/014_application_salary_floor.sql: APPLICATION_COLS round-trip (spec item 1)', () => {
  test('salary_floor, review_verdict, review_findings round-trip through getApplication()', async () => {
    const { id } = await seedApplication('docs_ready');
    await client.query(
      `UPDATE ic_job_applications SET salary_floor = $2, review_verdict = $3, review_findings = $4::jsonb WHERE id = $1`,
      [id, 250000, 'FAIL', JSON.stringify({ verdict: 'FAIL', critical_count: 1, important_count: 0, minor_count: 0, findings: [{ severity: 'CRITICAL', text: 'x' }] })],
    );
    const row = await getApplication(client, id);
    assert.equal(row.salary_floor, 250000);
    assert.equal(row.review_verdict, 'FAIL');
    assert.equal(row.review_findings.critical_count, 1);
    assert.deepEqual(row.review_findings.findings, [{ severity: 'CRITICAL', text: 'x' }]);
  });

  test('a fresh application has salary_floor set (from createApplication) and review_verdict/review_findings null', async () => {
    const listingId = await insertListing();
    const app = await createApplication(client, { listingId });
    assert.equal(typeof app.salary_floor, 'number');
    assert.equal(app.review_verdict, null);
    assert.equal(app.review_findings, null);
  });
});

describe('createApplication: salary_floor (one-click apply PR A spec item 1/3)', () => {
  const FLOORS = { texas_or_remote: 225000, relocation: 275000 };

  test('remote_mode "remote" stores the texas_or_remote floor', async () => {
    const listingId = await insertListing({ locationNorm: 'country-us', remoteMode: 'remote' });
    const app = await createApplication(client, { listingId, floors: FLOORS });
    assert.equal(app.salary_floor, 225000);
  });

  test('locationNorm "state-tx" stores the texas_or_remote floor even when remote_mode is onsite', async () => {
    const listingId = await insertListing({ locationNorm: 'state-tx', remoteMode: 'onsite' });
    const app = await createApplication(client, { listingId, floors: FLOORS });
    assert.equal(app.salary_floor, 225000);
  });

  test('every other location falls to the relocation floor', async () => {
    const listingId = await insertListing({ locationNorm: 'country-us', remoteMode: 'onsite' });
    const app = await createApplication(client, { listingId, floors: FLOORS });
    assert.equal(app.salary_floor, 275000);
  });

  test('a custom floors object (not the config default) is honored', async () => {
    const listingId = await insertListing({ locationNorm: 'state-tx', remoteMode: null });
    const app = await createApplication(client, { listingId, floors: { texas_or_remote: 111, relocation: 222 } });
    assert.equal(app.salary_floor, 111);
  });

  test('without a floors override, the real config/auto-apply.json floors are used', async () => {
    const listingId = await insertListing({ locationNorm: 'country-us', remoteMode: 'remote' });
    const app = await createApplication(client, { listingId });
    assert.equal(app.salary_floor, 225000);
  });
});

describe('transition(): every TRANSITIONS edge is accepted', () => {
  /** @type {Array<[string, string]>} */
  const edges = [];
  for (const [from, tos] of Object.entries(TRANSITIONS)) {
    for (const to of tos) edges.push([from, to]);
  }

  for (const [from, to] of edges) {
    // failed -> drafting is the redraft edge: only redraftFailed() may take it (tested below).
    if (from === 'failed' && to === 'drafting') continue;
    test(`${from} -> ${to}`, async () => {
      const { id } = await seedApplication(from);
      const opts = to === 'needs_human' ? { actor: 'apply', pending_question: { kind: 'question', label: 'test question' } } : { actor: 'apply' };
      const row = await transition(client, id, to, opts);
      assert.equal(row.state, to);
      const events = await listApplicationEvents(client, id);
      const last = events[events.length - 1];
      assert.equal(last.from_state, from);
      assert.equal(last.to_state, to);
    });
  }
});

describe('failed -> drafting is reachable only through redraftFailed()', () => {
  test('the edge exists in TRANSITIONS and failed still does not reach submitting or submitted', () => {
    assert.deepEqual([...TRANSITIONS.failed].sort(), ['approved', 'drafting', 'withdrawn']);
  });
  test('generic transition() refuses failed -> drafting and leaves the row failed', async () => {
    const { id } = await seedApplication('failed', { attempt: 1, error: 'boom' });
    await assert.rejects(transition(client, id, 'drafting', { actor: 'apply' }), /except through redraftFailed/);
    assert.equal((await getApplication(client, id)).state, 'failed');
  });
  test('redraftFailed() moves failed -> drafting (never approved), clears the resume link and verdict, records the event', async () => {
    const { id, listingId } = await seedApplication('failed', { attempt: 1, error: 'boom' });
    const docId = await insertDocument(listingId, 'resume', 'resumes/old.docx');
    await client.query(`UPDATE ic_job_applications SET resume_doc_id = $2, review_verdict = 'PASS' WHERE id = $1`, [id, docId]);
    const row = await redraftFailed(client, id, { actor: 'dashboard' });
    assert.equal(row.state, 'drafting');
    assert.equal(row.resume_doc_id, null);
    assert.equal(row.review_verdict, null);
    const events = await listApplicationEvents(client, id);
    assert.equal(events[events.length - 1].from_state, 'failed');
    assert.equal(events[events.length - 1].to_state, 'drafting');
  });
  test('redraftFailed() rejects a row that is not failed', async () => {
    const { id } = await seedApplication('approved');
    await assert.rejects(redraftFailed(client, id, {}), /requires application \d+ to be in state "failed"/);
  });
  test('redraftFailed() refuses when the submit marker exists (never re-armed)', async () => {
    const { id } = await seedApplication('failed');
    await recordSubmitRequestSent(client, id);
    await assert.rejects(redraftFailed(client, id, {}), /submit request sent/);
    assert.equal((await getApplication(client, id)).state, 'failed');
  });
});

describe('transition(): approved -> needs_human (Easy Apply page-state park, spec v2 B1)', () => {
  test('an approved application can be parked with kind easy_apply_unverified before any worker run', async () => {
    assert.ok(TRANSITIONS.approved.includes('needs_human'));
    const { id } = await seedApplication('approved');
    const row = await transition(client, id, 'needs_human', {
      actor: 'apply', pending_question: { kind: 'easy_apply_unverified', label: 'LinkedIn page did not show Easy Apply', branch: 'external' },
    });
    assert.equal(row.state, 'needs_human');
    assert.equal(row.pending_question.kind, 'easy_apply_unverified');
  });
});

describe('transition(): a sample of illegal transitions is rejected', () => {
  const illegal = [
    ['drafting', 'approved'],
    ['drafting', 'submitted'],
    ['confirmed', 'submitted'],
    ['withdrawn', 'drafting'],
    ['submitted', 'submitting'],
    ['needs_human', 'docs_ready'],
  ];
  for (const [from, to] of illegal) {
    test(`${from} -> ${to} is rejected`, async () => {
      const { id } = await seedApplication(from);
      await assert.rejects(transition(client, id, to, { actor: 'mcp' }), /cannot transition/);
      const row = await getApplication(client, id);
      assert.equal(row.state, from, 'state is unchanged after a rejected transition');
    });
  }

  test('transitioning a nonexistent application raises NOT_FOUND', async () => {
    await assert.rejects(transition(client, 999999999, 'withdrawn', {}), (err) => {
      assert.equal(/** @type {any} */ (err).code, 'NOT_FOUND');
      return true;
    });
  });

  test('an unrecognized actor is rejected before any row is touched', async () => {
    const { id } = await seedApplication('drafting');
    await assert.rejects(transition(client, id, 'withdrawn', { actor: 'not-a-real-actor' }), /actor must be one of/);
    const row = await getApplication(client, id);
    assert.equal(row.state, 'drafting');
  });
});

describe('pending_question shape rules', () => {
  test('entering needs_human with no pending_question is rejected', async () => {
    const { id } = await seedApplication('drafting');
    await assert.rejects(transition(client, id, 'needs_human', { actor: 'apply' }), /pending_question is required/);
  });

  test('pending_question with no kind is rejected', async () => {
    const { id } = await seedApplication('drafting');
    await assert.rejects(transition(client, id, 'needs_human', { actor: 'apply', pending_question: {} }), /pending_question\.kind/);
  });

  test('kind "credential" requires target and username', async () => {
    const { id: id1 } = await seedApplication('drafting');
    await assert.rejects(
      transition(client, id1, 'needs_human', { actor: 'apply', pending_question: { kind: 'credential' } }),
      /pending_question\.target/,
    );
    const { id: id2 } = await seedApplication('drafting');
    await assert.rejects(
      transition(client, id2, 'needs_human', { actor: 'apply', pending_question: { kind: 'credential', target: 'ic-jobsearch/foo' } }),
      /pending_question\.username/,
    );
    const { id: id3 } = await seedApplication('drafting');
    const row = await transition(client, id3, 'needs_human', {
      actor: 'apply', pending_question: { kind: 'credential', target: 'ic-jobsearch/foo', username: 'a@b.com' },
    });
    assert.equal(row.state, 'needs_human');
    assert.equal(row.pending_question.kind, 'credential');
  });

  test('kind "question" requires label', async () => {
    const { id: id1 } = await seedApplication('drafting');
    await assert.rejects(
      transition(client, id1, 'needs_human', { actor: 'apply', pending_question: { kind: 'question' } }),
      /pending_question\.label/,
    );
    const { id: id2 } = await seedApplication('drafting');
    const row = await transition(client, id2, 'needs_human', { actor: 'apply', pending_question: { kind: 'question', label: 'salary?' } });
    assert.equal(row.state, 'needs_human');
  });

  test('an unrecognized kind is permitted as-is (total classification, generic card)', async () => {
    const { id } = await seedApplication('drafting');
    const row = await transition(client, id, 'needs_human', { actor: 'apply', pending_question: { kind: 'captcha' } });
    assert.equal(row.state, 'needs_human');
    assert.equal(row.pending_question.kind, 'captcha');
  });

  test('leaving needs_human clears pending_question', async () => {
    const { id } = await seedApplication('needs_human', { pending_question: JSON.stringify({ kind: 'question', label: 'x' }) });
    const row = await transition(client, id, 'submitted', { actor: 'apply' });
    assert.equal(row.state, 'submitted');
    assert.equal(row.pending_question, null);
  });
});

describe('resume() and retry(): needs_human/failed -> approved, incrementing attempt', () => {
  test('resume() moves needs_human -> approved and increments attempt', async () => {
    const { id } = await seedApplication('needs_human', { pending_question: JSON.stringify({ kind: 'question', label: 'x' }), attempt: 2 });
    const row = await resume(client, id, { actor: 'dashboard' });
    assert.equal(row.state, 'approved');
    assert.equal(row.attempt, 3);
    assert.equal(row.pending_question, null);
  });

  test('resume() rejects when the application is not in needs_human', async () => {
    const { id } = await seedApplication('drafting');
    await assert.rejects(resume(client, id, {}), /resume\(\) requires application \d+ to be in state "needs_human"/);
  });

  test('retry() moves failed -> approved and increments attempt', async () => {
    const { id } = await seedApplication('failed', { attempt: 1, error: 'boom' });
    const row = await retry(client, id, { actor: 'dashboard' });
    assert.equal(row.state, 'approved');
    assert.equal(row.attempt, 2);
  });

  test('retry() rejects when the application is not failed', async () => {
    const { id } = await seedApplication('needs_human', { pending_question: JSON.stringify({ kind: 'question', label: 'x' }) });
    await assert.rejects(retry(client, id, {}), /retry\(\) requires application \d+ to be in state "failed"/);
  });
});

describe('onDocumentLinked', () => {
  test('no application for the listing is a strict no-op', async () => {
    const listingId = await insertListing();
    const docId = await insertDocument(listingId, 'resume', 'resumes/no-app.docx');
    const out = await onDocumentLinked(client, listingId, 'resume', docId);
    assert.deepEqual(out, { ignored: true, reason: 'no_application' });
  });

  test('an application that is not drafting is a strict no-op (never overwrites doc links after drafting)', async () => {
    const { id, listingId } = await seedApplication('approved');
    const docId = await insertDocument(listingId, 'resume', 'resumes/not-drafting.docx');
    const out = await onDocumentLinked(client, listingId, 'resume', docId);
    assert.deepEqual(out, { ignored: true, reason: 'not_drafting' });
    const row = await getApplication(client, id);
    assert.equal(row.resume_doc_id, null);
  });

  test('an unsupported doc kind is a strict no-op even while drafting', async () => {
    const { listingId } = await seedApplication('drafting');
    const docId = await insertDocument(listingId, 'cheatsheet', 'cheatsheets/x.docx');
    const out = await onDocumentLinked(client, listingId, 'cheatsheet', docId);
    assert.deepEqual(out, { ignored: true, reason: 'unsupported_doc_kind' });
  });

  test('cross-listing integrity: a document belonging to a different listing is rejected', async () => {
    const { listingId } = await seedApplication('drafting');
    const otherListingId = await insertListing();
    const docId = await insertDocument(otherListingId, 'resume', 'resumes/other-listing.docx');
    await assert.rejects(onDocumentLinked(client, listingId, 'resume', docId), /belongs to listing/);
  });

  test('a nonexistent document id is rejected', async () => {
    const { listingId } = await seedApplication('drafting');
    await assert.rejects(onDocumentLinked(client, listingId, 'resume', 999999999), /not found/);
  });

  test('linking a resume while drafting sets resume_doc_id and transitions to docs_ready', async () => {
    const { id, listingId } = await seedApplication('drafting');
    const docId = await insertDocument(listingId, 'resume', 'resumes/link.docx');
    const out = await onDocumentLinked(client, listingId, 'resume', docId, { actor: 'mcp' });
    assert.equal(out.ignored, false);
    assert.equal(out.application.state, 'docs_ready');
    const row = await getApplication(client, id);
    assert.equal(row.resume_doc_id, docId);
    assert.equal(row.state, 'docs_ready');
  });

  test('linking a cover letter while drafting sets coverletter_doc_id but does not transition', async () => {
    const { id, listingId } = await seedApplication('drafting');
    const docId = await insertDocument(listingId, 'coverletter', 'coverletters/link.docx');
    const out = await onDocumentLinked(client, listingId, 'coverletter', docId, { actor: 'mcp' });
    assert.equal(out.ignored, false);
    assert.equal(out.application.state, 'drafting');
    const row = await getApplication(client, id);
    assert.equal(row.coverletter_doc_id, docId);
    assert.equal(row.state, 'drafting');
  });

  test('review verdict invalidation: a NEW resume clears PASS verdict+findings (both link paths); same resume id and cover letters keep it; link-then-review ends PASS', async () => {
    for (const scoped of [false, true]) {
      const { id, listingId } = await seedApplication('drafting');
      const link = (kind, docId) => (scoped
        ? onDocumentLinkedForApplication(client, id, listingId, kind, docId, { actor: 'mcp' })
        : onDocumentLinked(client, listingId, kind, docId, { actor: 'mcp' }));
      const docA = await insertDocument(listingId, 'resume', `resumes/inval-a-${scoped}.docx`);
      const docB = await insertDocument(listingId, 'resume', `resumes/inval-b-${scoped}.docx`);
      const cover = await insertDocument(listingId, 'coverletter', `coverletters/inval-${scoped}.docx`);
      const setVerdict = () => client.query(`UPDATE ic_job_applications SET review_verdict = 'PASS', review_findings = '{"ok":true}'::jsonb WHERE id = $1`, [id]);
      const backToDrafting = () => client.query(`UPDATE ic_job_applications SET state = 'drafting' WHERE id = $1`, [id]);

      // Normal sequence: draft -> link -> review writes verdict afterward -> PASS persists.
      await link('resume', docA);
      await setVerdict();
      assert.equal((await getApplication(client, id)).review_verdict, 'PASS', 'link-then-review ends PASS');

      // Cover-letter link keeps the verdict.
      await backToDrafting();
      await link('coverletter', cover);
      let row = await getApplication(client, id);
      assert.equal(row.review_verdict, 'PASS', 'cover-letter link keeps verdict');
      assert.deepEqual(row.review_findings, { ok: true });

      // Relinking the same resume id keeps it.
      await backToDrafting();
      await link('resume', docA);
      row = await getApplication(client, id);
      assert.equal(row.review_verdict, 'PASS', 'same resume id keeps verdict');

      // A different resume clears both.
      await backToDrafting();
      await link('resume', docB);
      row = await getApplication(client, id);
      assert.equal(row.resume_doc_id, docB);
      assert.equal(row.review_verdict, null);
      assert.equal(row.review_findings, null);
    }
  });

  test('the normal single-drafting-application case never logs the multiple-drafting warning', async () => {
    // sql/012's partial unique index (WHERE state <> 'withdrawn') makes a genuine SECOND drafting row for
    // one listing structurally impossible to construct against the real schema without dropping that
    // constraint -- which is exactly the point of the defensive count check this exercises the "normal,
    // constraint-holds" side of. The >1 branch itself is covered by direct inspection of the code path
    // (it is a plain `count(*) > 1` check with no other logic) rather than forcing a DB-constraint
    // violation in a test, which would risk corrupting the shared test DB's invariant for other files
    // running concurrently. See this PR's blind-spots note.
    const { listingId } = await seedApplication('drafting');
    /** @type {any[]} */
    const warnings = [];
    const docId = await insertDocument(listingId, 'resume', 'resumes/single-drafting.docx');
    const out = await onDocumentLinked(client, listingId, 'resume', docId, { actor: 'mcp', log: (f) => warnings.push(f) });
    assert.equal(out.ignored, false);
    assert.equal(warnings.length, 0);
  });
});

describe('onDocumentLinkedForApplication (one-click apply PR A spec item 4): application-scoped linking', () => {
  test('links to the SPECIFIED application, never "most recent for the listing"', async () => {
    // Two applications across time for related-but-different listings, to prove the function truly
    // targets applicationId and not merely "the most recent drafting row it can find."
    const { id: appA, listingId: listingA } = await seedApplication('drafting');
    const docId = await insertDocument(listingA, 'resume', 'resumes/scoped.docx');
    const out = await onDocumentLinkedForApplication(client, appA, listingA, 'resume', docId, { actor: 'mcp' });
    assert.equal(out.ignored, false);
    assert.equal(out.application.id, appA);
    assert.equal(out.application.state, 'docs_ready');
    const row = await getApplication(client, appA);
    assert.equal(row.resume_doc_id, docId);
  });

  test('a mismatched listingId (application belongs to a different listing) is rejected with VALIDATION', async () => {
    const { id: appId, listingId } = await seedApplication('drafting');
    const otherListingId = await insertListing();
    const docId = await insertDocument(listingId, 'resume', 'resumes/mismatch.docx');
    await assert.rejects(
      onDocumentLinkedForApplication(client, appId, otherListingId, 'resume', docId),
      (err) => { assert.equal(/** @type {any} */ (err).code, 'VALIDATION'); assert.match(/** @type {Error} */ (err).message, /belongs to listing/); return true; },
    );
  });

  test('a document belonging to a different listing than both applicationId and listingId is rejected', async () => {
    const { id: appId, listingId } = await seedApplication('drafting');
    const otherListingId = await insertListing();
    const docId = await insertDocument(otherListingId, 'resume', 'resumes/wrong-doc-listing.docx');
    await assert.rejects(onDocumentLinkedForApplication(client, appId, listingId, 'resume', docId), /belongs to listing/);
  });

  test('a nonexistent applicationId is NOT_FOUND', async () => {
    const listingId = await insertListing();
    const docId = await insertDocument(listingId, 'resume', 'resumes/no-app.docx');
    await assert.rejects(onDocumentLinkedForApplication(client, 999999999, listingId, 'resume', docId), (err) => {
      assert.equal(/** @type {any} */ (err).code, 'NOT_FOUND');
      return true;
    });
  });

  test('an application that is not drafting is a strict no-op, matching onDocumentLinked', async () => {
    const { id: appId, listingId } = await seedApplication('approved');
    const docId = await insertDocument(listingId, 'resume', 'resumes/not-drafting-scoped.docx');
    const out = await onDocumentLinkedForApplication(client, appId, listingId, 'resume', docId);
    assert.deepEqual(out, { ignored: true, reason: 'not_drafting' });
  });

  test('a race scenario: a SECOND application created for the same listing after the first started drafting still links to the FIRST (correct) applicationId', async () => {
    const { id: firstId, listingId } = await seedApplication('drafting');
    // Simulate the race the adversary finding worried about: withdraw the first app's own "activeness"
    // constraint by first withdrawing it (so a second createApplication is legal), representing "a second
    // application exists for this listing by the time the resume run's render_doc call lands" -- the
    // scoped function must still resolve to the id it was given, not silently re-target the newer row.
    await transition(client, firstId, 'withdrawn', { actor: 'mcp' });
    const second = await createApplication(client, { listingId });
    const docId = await insertDocument(listingId, 'resume', 'resumes/race.docx');
    // A caller still holding the FIRST (now withdrawn) applicationId gets a clean not_drafting no-op, not
    // a silent link to the wrong (second) application.
    const out = await onDocumentLinkedForApplication(client, firstId, listingId, 'resume', docId);
    assert.deepEqual(out, { ignored: true, reason: 'not_drafting' });
    const secondRow = await getApplication(client, second.id);
    assert.equal(secondRow.resume_doc_id, null, 'the second application was never touched by a call scoped to the first id');
  });
});

describe('recordApplicationEvent (one-click apply PR A: standalone note/error/progress events)', () => {
  test('records a note/error/progress event with no state transition', async () => {
    const { id } = await seedApplication('drafting');
    await recordApplicationEvent(client, { applicationId: id, kind: 'error', actor: 'apply', note: 'resume runner failed: no_description' });
    const events = await listApplicationEvents(client, id);
    const last = events[events.length - 1];
    assert.equal(last.kind, 'error');
    assert.equal(last.actor, 'apply');
    assert.match(last.note, /no_description/);
    const row = await getApplication(client, id);
    assert.equal(row.state, 'drafting', 'no state transition occurs');
  });

  test('rejects an unrecognized kind', async () => {
    const { id } = await seedApplication('drafting');
    await assert.rejects(recordApplicationEvent(client, { applicationId: id, kind: /** @type {any} */ ('bogus-kind'), actor: 'apply' }), /kind must be one of/);
  });

  test('stores arbitrary meta as jsonb', async () => {
    const { id } = await seedApplication('drafting');
    await recordApplicationEvent(client, { applicationId: id, kind: 'progress', actor: 'apply', note: 'resume runner CLI result', meta: { cost_usd: 0.28, turns: 14, is_error: false, session_id: 'abc' } });
    const events = await listApplicationEvents(client, id);
    const last = events[events.length - 1];
    assert.equal(last.meta.cost_usd, 0.28);
    assert.equal(last.meta.session_id, 'abc');
  });
});

describe('markSubmitted: listing status guard', () => {
  test('writes "applied" when the listing status is pre-application (NULL or triage group)', async () => {
    const { id, listingId } = await seedApplication('submitting', { attempt: 1 });
    await client.query(`UPDATE ic_job_listings SET status = 'new' WHERE id = $1`, [listingId]);
    const row = await markSubmitted(client, id, { confirmationRef: 'ref-123' });
    assert.equal(row.state, 'submitted');
    assert.equal(row.confirmation_ref, 'ref-123');
    assert.ok(row.submitted_at);
    const listing = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(listing.rows[0].status, 'applied');
  });

  test('leaves an already-closed listing status untouched and records a note event', async () => {
    const { id, listingId } = await seedApplication('submitting');
    await client.query(`UPDATE ic_job_listings SET status = 'lost' WHERE id = $1`, [listingId]);
    await markSubmitted(client, id, { confirmationRef: 'ref-456' });
    const listing = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(listing.rows[0].status, 'lost', 'listing status must not be overwritten');
    const events = await listApplicationEvents(client, id);
    assert.ok(events.some((e) => e.kind === 'note' && e.note.includes('lost')));
  });

  test('leaves a listing already past applied (interviewing) untouched', async () => {
    const { id, listingId } = await seedApplication('submitting');
    await client.query(`UPDATE ic_job_listings SET status = 'interviewing' WHERE id = $1`, [listingId]);
    await markSubmitted(client, id, {});
    const listing = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(listing.rows[0].status, 'interviewing');
  });
});

describe('markSubmittedUnwrapped: unconditional 5-day nudge follow-up (apply pipeline slice 7)', () => {
  test('markSubmitted() creates a followup due 5 days later, correlated by created_from', async () => {
    const { id, listingId } = await seedApplication('submitting');
    const before = new Date();
    const row = await markSubmitted(client, id, {});
    const f = await client.query(`SELECT * FROM ic_followups WHERE created_from = $1`, [`${APPLY_NUDGE_PREFIX}${id}`]);
    assert.equal(f.rowCount, 1);
    const followup = f.rows[0];
    assert.equal(followup.listing_id, listingId);
    assert.equal(followup.status, 'open');
    const expectedDue = new Date(new Date(row.submitted_at).getTime() + 5 * 24 * 60 * 60 * 1000);
    assert.ok(Math.abs(new Date(followup.due_at).getTime() - expectedDue.getTime()) < 5000);
    assert.ok(new Date(followup.due_at).getTime() > before.getTime());
  });

  test('markAppliedByHand() ("I applied by hand") ALSO creates the nudge -- every submitted transition, not just the worker path', async () => {
    const { id } = await seedApplication('needs_human', { pending_question: { kind: 'credential', target: 'x', username: 'y' } });
    await markAppliedByHand(client, id, {});
    const f = await client.query(`SELECT id FROM ic_followups WHERE created_from = $1`, [`${APPLY_NUDGE_PREFIX}${id}`]);
    assert.equal(f.rowCount, 1);
  });

  test('the nudge is created exactly once per application (the state machine cannot re-enter "submitted")', async () => {
    const { id } = await seedApplication('submitting');
    await markSubmitted(client, id, {});
    const f = await client.query(`SELECT id FROM ic_followups WHERE created_from = $1`, [`${APPLY_NUDGE_PREFIX}${id}`]);
    assert.equal(f.rowCount, 1);
    // 'submitted' has no outgoing edge back to 'submitting' in TRANSITIONS, so there is no legal way to
    // route this same application through markSubmittedUnwrapped a second time -- this assertion documents
    // that invariant rather than attempting (and failing) a second call.
    assert.deepEqual(TRANSITIONS.submitted, ['confirmed', 'withdrawn']);
  });
});

describe('reconcileStale', () => {
  test('moves a stale "submitting" application to failed with a recorded reason', async () => {
    const { id } = await seedApplication('submitting');
    await client.query(`UPDATE ic_job_applications SET updated_at = now() - interval '30 minutes' WHERE id = $1`, [id]);
    const results = await reconcileStale(client, { maxAgeMinutes: 10 });
    assert.ok(results.some((r) => r.id === id));
    const row = await getApplication(client, id);
    assert.equal(row.state, 'failed');
    assert.equal(row.error, 'stale submitting reconciled');
  });

  test('does not touch a recently-updated "submitting" application', async () => {
    const { id } = await seedApplication('submitting');
    await reconcileStale(client, { maxAgeMinutes: 10 });
    const row = await getApplication(client, id);
    assert.equal(row.state, 'submitting');
  });

  test('a stale "submitting" application that already recorded submit_request_sent goes to needs_human, never failed (apply pipeline slice 5, duplicate-application guard)', async () => {
    // Seeded via real transitions (not the raw-SQL seedApplication helper) so the 'state' event
    // hasSubmitRequestSentThisAttempt scopes its lookup against actually exists -- exactly how a real
    // approved -> submitting transition always behaves in production.
    const { id } = await seedApplication('approved');
    await transition(client, id, 'submitting', { actor: 'apply' });
    await recordSubmitRequestSent(client, id);
    await client.query(`UPDATE ic_job_applications SET updated_at = now() - interval '30 minutes' WHERE id = $1`, [id]);
    const results = await reconcileStale(client, { maxAgeMinutes: 10 });
    assert.ok(results.some((r) => r.id === id));
    const row = await getApplication(client, id);
    assert.equal(row.state, 'needs_human');
    // Unattended submit spec item 4: crash recovery after the marker routes to submit_unconfirmed.
    assert.equal(row.pending_question.kind, 'submit_unconfirmed');
  });

  test('a submit_request_sent event from an EARLIER attempt blocks every re-arm and still counts at stale reconcile (spec v2 C2)', async () => {
    // Before C2 an earlier attempt's marker was ignored ("this attempt only"), so a Retry could submit a
    // second time. Now the marker counts from ANY attempt: Retry (failed -> approved) is refused under the
    // row lock, and a stale row (here forced back to submitting by raw SQL, as a legacy row would be) is
    // reconciled to submit_unconfirmed, never to a retryable 'failed'.
    const { id } = await seedApplication('approved');
    await transition(client, id, 'submitting', { actor: 'apply' });
    await recordSubmitRequestSent(client, id);
    await transition(client, id, 'failed', { actor: 'apply', error: 'first attempt failed' });
    await assert.rejects(() => retry(client, id, {}), (err) => err instanceof Error && /never re-armed/.test(err.message));
    assert.equal((await getApplication(client, id)).state, 'failed');
    await client.query(`UPDATE ic_job_applications SET state = 'submitting', updated_at = now() - interval '30 minutes' WHERE id = $1`, [id]);
    await reconcileStale(client, { maxAgeMinutes: 10 });
    const row = await getApplication(client, id);
    assert.equal(row.state, 'needs_human');
    assert.equal(row.pending_question.kind, 'submit_unconfirmed');
  });
});

describe('recordSubmitRequestSent / hasSubmitRequestSentThisAttempt (apply pipeline slice 5)', () => {
  test('false before any submit_request_sent event; true right after one is recorded for the current submitting attempt', async () => {
    const { id } = await seedApplication('approved');
    assert.equal(await hasSubmitRequestSentThisAttempt(client, id), false);
    await transition(client, id, 'submitting', { actor: 'apply' });
    assert.equal(await hasSubmitRequestSentThisAttempt(client, id), false);
    await recordSubmitRequestSent(client, id);
    assert.equal(await hasSubmitRequestSentThisAttempt(client, id), true);
  });

  test('an application that never reached submitting reports false, never throws', async () => {
    const { id } = await seedApplication('drafting');
    assert.equal(await hasSubmitRequestSentThisAttempt(client, id), false);
  });
});

describe('markAppliedByHand (apply pipeline slice 5, "I applied by hand")', () => {
  test('needs_human -> submitted, no attempt increment, listing status moves to applied when pre-application', async () => {
    const { id, listingId } = await seedApplication('needs_human', { pending_question: { kind: 'unrecognized_page', label: 'x' } });
    const before = await getApplication(client, id);
    const row = await markAppliedByHand(client, id);
    assert.equal(row.state, 'submitted');
    assert.equal(row.attempt, before.attempt, 'markAppliedByHand must never increment attempt');
    const listing = await client.query('SELECT status FROM ic_job_listings WHERE id = $1', [listingId]);
    assert.equal(listing.rows[0].status, 'applied');
    const events = await listApplicationEvents(client, id);
    assert.ok(events.some((e) => e.kind === 'state' && e.to_state === 'submitted'));
  });

  test('rejects when the application is not currently needs_human', async () => {
    const { id } = await seedApplication('drafting');
    await assert.rejects(() => markAppliedByHand(client, id), /needs_human/);
  });
});

describe('ATS_TYPES / APPLICATION_STATES are exported, closed lists', () => {
  test('ATS_TYPES includes every plan-listed value', () => {
    for (const t of ['greenhouse', 'lever', 'workday', 'dayforce', 'indeed_easy', 'linkedin_easy', 'icims', 'smartrecruiters', 'unknown']) {
      assert.ok(ATS_TYPES.includes(t));
    }
  });
});

describe('getApplicationForListing (apply pipeline slice 3)', () => {
  test('returns null when the listing has no application', async () => {
    const listingId = await insertListing();
    assert.equal(await getApplicationForListing(client, listingId), null);
  });

  test('returns the most recent non-withdrawn application, never a withdrawn one', async () => {
    const listingId = await insertListing();
    const first = await createApplication(client, { listingId });
    await transition(client, first.id, 'withdrawn', { actor: 'mcp' });
    const second = await createApplication(client, { listingId });
    const found = await getApplicationForListing(client, listingId);
    assert.equal(found.id, second.id);
    assert.equal(found.state, 'drafting');
  });
});

describe('approve() (apply pipeline slice 3): docs_ready -> approved, hashes stored in one transaction', () => {
  /** @type {string} */
  let outputRoot;
  const RESUME_REL = 'resumes/ZZ-Approve-Test.docx';
  const COVER_REL = 'coverletters/ZZ-Approve-Test-Cover.docx';
  const RESUME_BYTES = 'resume-fixture-bytes';
  const COVER_BYTES = 'coverletter-fixture-bytes';

  before(() => {
    outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-approve-'));
    fs.mkdirSync(path.join(outputRoot, 'resumes'), { recursive: true });
    fs.mkdirSync(path.join(outputRoot, 'coverletters'), { recursive: true });
    fs.writeFileSync(path.join(outputRoot, 'resumes', 'ZZ-Approve-Test.docx'), RESUME_BYTES);
    fs.writeFileSync(path.join(outputRoot, 'coverletters', 'ZZ-Approve-Test-Cover.docx'), COVER_BYTES);
  });
  after(() => {
    fs.rmSync(outputRoot, { recursive: true, force: true });
  });

  /** @param {string} state @param {{ resumeRelPath?: string, coverletterRelPath?: string }} [docs] */
  async function seedWithDocs(state, docs = {}) {
    const listingId = await insertListing();
    const resumeDocId = docs.resumeRelPath ? await insertDocument(listingId, 'resume', docs.resumeRelPath) : null;
    const coverletterDocId = docs.coverletterRelPath ? await insertDocument(listingId, 'coverletter', docs.coverletterRelPath) : null;
    const r = await client.query(
      `INSERT INTO ic_job_applications (listing_id, state, resume_doc_id, coverletter_doc_id) VALUES ($1, $2, $3, $4) RETURNING id`,
      [listingId, state, resumeDocId, coverletterDocId],
    );
    return { id: Number(r.rows[0].id), listingId, resumeDocId, coverletterDocId };
  }

  test('happy path: resume + cover letter both linked, both hashes stored, approved_at set, state -> approved', async () => {
    const { id } = await seedWithDocs('docs_ready', { resumeRelPath: RESUME_REL, coverletterRelPath: COVER_REL });
    const row = await approve(client, id, { outputRoot, actor: 'dashboard' });
    assert.equal(row.state, 'approved');
    assert.equal(row.resume_hash, crypto.createHash('sha256').update(RESUME_BYTES).digest('hex'));
    assert.equal(row.coverletter_hash, crypto.createHash('sha256').update(COVER_BYTES).digest('hex'));
    assert.ok(row.approved_at, 'approved_at must be set by approve()');
    const events = await listApplicationEvents(client, id);
    const last = events[events.length - 1];
    assert.equal(last.kind, 'state');
    assert.equal(last.from_state, 'docs_ready');
    assert.equal(last.to_state, 'approved');
  });

  test('stale or foreign resume: approve() refuses with STALE_RESUME, nothing written, state stays docs_ready', async () => {
    const { id } = await seedWithDocs('docs_ready', { resumeRelPath: RESUME_REL });
    setGateHooksForTests({ resumeGate: () => ({ ok: false, missing: ['Advisicon'], reason: 'missing employers: Advisicon' }), docxValid: () => true });
    try {
      await assert.rejects(approve(client, id, { outputRoot }), (err) => /** @type {any} */ (err).code === 'STALE_RESUME' && /Advisicon/.test(/** @type {any} */ (err).details.missing));
    } finally {
      setGateHooksForTests({ resumeGate: () => ({ ok: true, missing: [], reason: null }), docxValid: () => true });
    }
    const row = await getApplication(client, id);
    assert.equal(row.state, 'docs_ready');
    assert.equal(row.resume_hash, null);
    assert.equal(row.approved_at, null);
  });

  test('resume only: coverletter_hash stays null, resume_hash is still stored', async () => {
    const { id } = await seedWithDocs('docs_ready', { resumeRelPath: RESUME_REL });
    const row = await approve(client, id, { outputRoot });
    assert.equal(row.state, 'approved');
    assert.equal(row.resume_hash, crypto.createHash('sha256').update(RESUME_BYTES).digest('hex'));
    assert.equal(row.coverletter_hash, null);
  });

  test('blocked from a state other than docs_ready, row left unchanged', async () => {
    const { id } = await seedWithDocs('drafting', { resumeRelPath: RESUME_REL });
    await assert.rejects(approve(client, id, { outputRoot }), /requires application \d+ to be in state "docs_ready"/);
    const row = await getApplication(client, id);
    assert.equal(row.state, 'drafting');
    assert.equal(row.resume_hash, null);
  });

  test('blocked without a linked resume document, even in docs_ready', async () => {
    const { id } = await seedWithDocs('docs_ready', {});
    await assert.rejects(approve(client, id, { outputRoot }), /requires application \d+ to have a linked resume document/);
  });

  test('a nonexistent application raises NOT_FOUND', async () => {
    await assert.rejects(approve(client, 999999999, { outputRoot }), (err) => {
      assert.equal(/** @type {any} */ (err).code, 'NOT_FOUND');
      return true;
    });
  });
});

describe('approve() blockers (review-approvals-list PR spec A2): blocked employer, closed listing status, sibling active', () => {
  /** @type {string} */
  let outputRoot;
  const RESUME_REL = 'resumes/ZZ-Approve-Blockers-Test.docx';

  before(() => {
    outputRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'jobsearch-approve-blockers-'));
    fs.mkdirSync(path.join(outputRoot, 'resumes'), { recursive: true });
    fs.writeFileSync(path.join(outputRoot, RESUME_REL), 'resume-fixture-bytes');
  });
  after(() => {
    fs.rmSync(outputRoot, { recursive: true, force: true });
  });

  /** Unique-per-call company_norm/title_norm (never the shared 'applications test co'/'applications test'
   * literal this file's other describe blocks use): classifyExclusion's (c)/(d) branches search for a
   * company+title match GLOBALLY across every non-withdrawn application in the real test DB, not scoped
   * to this file's own listingIds -- a shared company_norm would risk an incidental match against another
   * test's own leftover 'approved'/'submitted' rows, exactly the collision seedUniqueListing() in
   * test/dashboard-apply-now-route.test.js already documents and avoids the same way.
   * @param {Partial<{ company: string, companyNorm: string, status: string|null, duplicateOf: number|null }>} o */
  async function insertCustomListing(o = {}) {
    const n = Math.floor(Math.random() * 1e9);
    const r = await client.query(
      `INSERT INTO ic_job_listings (title, company, source, external_id, record_kind, company_norm, title_norm, location_norm, dedup_hash, last_seen, status, duplicate_of)
       VALUES ('Approve Blockers Test', $1, $2, $3, 'listing', $4, $5, 'legacy-unknown', $6, now(), $7, $8) RETURNING id`,
      [
        o.company ?? CO, `zz-test-applications-blockers-${process.pid}`, `zz-test-applications-blockers-${process.pid}:${n}`,
        o.companyNorm ?? `zzapproveblockersco${n}`, `zzapproveblockersrole${n}`, `zz-applications-blockers-hash-${n}`,
        o.status ?? null, o.duplicateOf ?? null,
      ],
    );
    const id = Number(r.rows[0].id);
    listingIds.push(id);
    return id;
  }

  /** A docs_ready application with a linked resume, inserted directly (bypassing applications.js's own
   * validation, same house pattern as this file's own seedApplication()) so its state and resume link are
   * both set in one INSERT. @param {number} listingId @param {string} relPath */
  async function seedDocsReadyWithResume(listingId, relPath = RESUME_REL) {
    const resumeDocId = await insertDocument(listingId, 'resume', relPath);
    const r = await client.query(
      `INSERT INTO ic_job_applications (listing_id, state, resume_doc_id) VALUES ($1, 'docs_ready', $2) RETURNING id`,
      [listingId, resumeDocId],
    );
    return Number(r.rows[0].id);
  }

  test('blocked employer (built-in blocked company, subset match): rejected, application left in docs_ready', async () => {
    const listingId = await insertCustomListing({ company: 'Immunotec Research Ltd', companyNorm: 'immunotec research' });
    const appId = await seedDocsReadyWithResume(listingId);
    await assert.rejects(approve(client, appId, { outputRoot }), /approve\(\) blocked: company matches blocked employer/);
    const row = await getApplication(client, appId);
    assert.equal(row.state, 'docs_ready');
    assert.equal(row.resume_hash, null, 'a rejected approve() must never write the hash columns');
  });

  test('closed listing status (STATUS_GROUPS.closed): rejected even though the exclusion classifier itself is eligible', async () => {
    const listingId = await insertCustomListing({ status: 'lost' });
    const appId = await seedDocsReadyWithResume(listingId, 'resumes/ZZ-Approve-Blockers-Closed.docx');
    await assert.rejects(approve(client, appId, { outputRoot }), new RegExp(`approve\\(\\) blocked: listing ${listingId} status is "lost" \\(closed\\)`));
    const row = await getApplication(client, appId);
    assert.equal(row.state, 'docs_ready');
  });

  // Follow-up fix: the closed-status blocker is dedup-tree-aware, matching blocked_company/
  // already_applied_listing/sibling_active above -- a docs_ready application sitting on a DUPLICATE
  // listing whose own status column is still open must still be blocked once the ROOT listing (the same
  // real job) has been marked closed. blocked_reason names the ROOT's own listing id, not the duplicate's.
  test('closed status on a dedup-tree ROOT (not the application\'s own listing): rejected, reason names the root', async () => {
    const rootId = await insertCustomListing({ status: 'dead' });
    const dupId = await insertCustomListing({ duplicateOf: rootId });
    const appId = await seedDocsReadyWithResume(dupId, 'resumes/ZZ-Approve-Blockers-Closed-Root.docx');
    await assert.rejects(approve(client, appId, { outputRoot }), new RegExp(`approve\\(\\) blocked: listing ${rootId} status is "dead" \\(closed\\)`));
    const row = await getApplication(client, appId);
    assert.equal(row.state, 'docs_ready');
  });

  // Note (documented, not a silent gap): a sibling in SIBLING_ACTIVE_STATES is by construction also a
  // non-withdrawn application, so the exclusion classifier's own already_applied_listing HARD branch
  // (checked first, via checkApplicationBlockers' `blocked` field) always fires for this exact case too --
  // the siblingActive-specific message in approve() is therefore never the one actually thrown today. The
  // functional requirement (reject when a sibling is already approved/submitting/submitted/confirmed) is
  // still met; this test asserts the rejection and the reason's provenance (already_applied_listing),
  // not the dead siblingActive wording. sibling_active remains independently useful on GET
  // /api/applications (A1), where it is reported alongside `blocked` rather than superseded by it.
  test('a sibling application on a duplicate listing already approved: rejected via already_applied_listing', async () => {
    const rootId = await insertCustomListing();
    const dupId = await insertCustomListing({ duplicateOf: rootId });
    const siblingResumeDocId = await insertDocument(rootId, 'resume', 'resumes/ZZ-Approve-Blockers-Sibling.docx');
    await client.query(`INSERT INTO ic_job_applications (listing_id, state, resume_doc_id) VALUES ($1, 'approved', $2)`, [rootId, siblingResumeDocId]);
    const appId = await seedDocsReadyWithResume(dupId, 'resumes/ZZ-Approve-Blockers-Dup.docx');
    await assert.rejects(approve(client, appId, { outputRoot }), /approve\(\) blocked: an active \(non-withdrawn\) application already exists for this listing or a listing it duplicates/);
    const row = await getApplication(client, appId);
    assert.equal(row.state, 'docs_ready');
  });

  test('still-allowed happy path: eligible company, open listing status, no sibling -> approve succeeds', async () => {
    const listingId = await insertCustomListing();
    const relPath = 'resumes/ZZ-Approve-Blockers-Happy.docx';
    fs.writeFileSync(path.join(outputRoot, relPath), 'happy-path-resume-bytes');
    const appId = await seedDocsReadyWithResume(listingId, relPath);
    const row = await approve(client, appId, { outputRoot });
    assert.equal(row.state, 'approved');
    assert.ok(row.approved_at);
  });
});

// Fixtures here are fake resume bytes; the stale or foreign resume content gate has its own tests
// (resume-content-gate.test.js), so these suites stand it in with an always-pass gate.
import { setGateHooksForTests } from '../src/core/resume-content-gate.js';
setGateHooksForTests({ resumeGate: () => ({ ok: true, missing: [], reason: null }), docxValid: () => true });
