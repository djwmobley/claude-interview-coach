// @ts-check
/**
 * Apply pipeline: applications and their state machine (slice 1, plan
 * `let-s-brainstorm-a-bit-humble-umbrella.md` section "1. Application concept", sql/012_applications.sql).
 *
 * TRANSITIONS below is the frozen, TOTAL state machine: every legal move from every state is listed
 * explicitly, and anything not listed throws VALIDATION. There is no catch-all "any state can go
 * anywhere" branch and no silent coercion -- a caller (this slice's tests, or a later slice's worker)
 * that asks for an illegal transition gets a clear, typed rejection before any row is touched.
 *
 * Rationale for the less obvious edges (recorded here, not only in the plan, so it survives independent
 * of the plan file):
 *   - needs_human -> submitted: "I applied by hand" (the dashboard's needs_human card offers this as an
 *     explicit action alongside Resume/Retry -- the human did the ATS form themselves and is telling the
 *     tracker so).
 *   - needs_human -> drafting (submit-on-resume spec amendment A2): the `--application` re-drive
 *     (bin/auto-apply.js's runSingleApplication) clears a resume_failed park (resume-runner.js's own
 *     visible-failure park, spec section 3) so the resume runner can run again, actor 'cli'. Never used
 *     to jump straight to docs_ready -- the resume runner's own document-link step performs that move,
 *     exactly as it does for a fresh drafting application.
 *   - needs_human -> approved and failed -> approved: Resume and Retry. Both re-enter the approved state
 *     (the point the worker picks up submission from) and both increment `attempt`, via the resume()/
 *     retry() helpers rather than the general transition() function, so a caller can never increment
 *     attempt from an arbitrary transition by accident.
 *   - submitting -> failed: covers both a worker-reported failure AND stale-crash reconciliation
 *     (reconcileStale() below) -- a worker that dies mid-submit leaves a row stuck in 'submitting'
 *     forever unless something notices and moves it on.
 *   - approved -> needs_human (Easy Apply page-state check, spec v2 B1): the morning Easy Apply phase
 *     re-checks the LinkedIn page right before the worker runs; when the page does not show exactly one Easy
 *     Apply control, the approved application is parked visibly (kind easy_apply_unverified) instead of
 *     being claimed into submitting. No worker ran, so `attempt` is untouched.
 *   - confirmed and withdrawn are terminal: neither has any outgoing edge in TRANSITIONS.
 *
 * Every function here that mutates a row wraps its own transaction (withTransaction) and does a
 * `SELECT ... FOR UPDATE` before validating, so two concurrent callers (e.g. a dashboard click racing a
 * worker tick) serialize on the row rather than corrupting it.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { checkResumeFile } from './resume-content-gate.js';
import { withTransaction, isUniqueViolation } from './db.js';
import { JobSearchError } from './errors.js';
import { EVENT_ACTORS } from './events.js';
import { applyMark } from '../tools/mark_jobs.js';
import { STATUS_GROUPS } from './statuses.js';
import { resolveOutputPath } from './documents.js';
import { createFollowup } from './followups.js';
import { loadConfig } from './config.js';
import { resolveFloor } from './salary-floor.js';
import { log as defaultLog } from './logger.js';
import { classifyExclusion, loadExclusionConfig, HARD_BRANCHES, walkDuplicateRoot, collectDuplicateTreeIds } from '../apply/exclusions.js';

/**
 * `created_from` prefix for the unconditional 5-day-nudge follow-up markSubmittedUnwrapped creates below
 * (apply pipeline slice 7, amended spec: "The 5-day nudge is created UNCONDITIONALLY on every submitted
 * transition... Correlation via the followup's created_from field = 'apply-nudge:<application_id>'").
 * Exported so src/apply/mail-confirm.js can look the row back up by exact prefix+id when an application
 * confirms, without either module re-deriving or hardcoding the format twice.
 */
export const APPLY_NUDGE_PREFIX = 'apply-nudge:';

/** Milliseconds in the nudge's 5-day window. */
const APPLY_NUDGE_DAYS = 5;

/** ic_job_applications.ats_type CHECK values (sql/012_applications.sql). */
export const ATS_TYPES = Object.freeze([
  'greenhouse', 'lever', 'workday', 'dayforce', 'indeed_easy', 'linkedin_easy', 'icims', 'smartrecruiters', 'company_site', 'unknown',
]);

/** ic_job_applications.state CHECK values (sql/012_applications.sql). Keys of TRANSITIONS below, in the same order. */
export const APPLICATION_STATES = Object.freeze([
  'drafting', 'docs_ready', 'approved', 'submitting', 'submitted', 'confirmed', 'failed', 'needs_human', 'withdrawn',
]);

/**
 * The frozen, total state machine. Every array is itself frozen so a caller cannot mutate the allowed
 * set at runtime. A state with no outgoing edges (confirmed, withdrawn) is terminal.
 * @type {Readonly<Record<string, readonly string[]>>}
 */
export const TRANSITIONS = Object.freeze({
  drafting: Object.freeze(['docs_ready', 'needs_human', 'withdrawn']),
  docs_ready: Object.freeze(['approved', 'drafting', 'withdrawn']),
  approved: Object.freeze(['submitting', 'needs_human', 'withdrawn']),
  submitting: Object.freeze(['submitted', 'needs_human', 'failed']),
  submitted: Object.freeze(['confirmed', 'withdrawn']),
  needs_human: Object.freeze(['approved', 'submitted', 'drafting', 'withdrawn']),
  // failed -> drafting is the redraft edge. transitionUnwrapped refuses it unless the caller is
  // redraftFailed() (helperName guard), so no automatic path can take it.
  failed: Object.freeze(['approved', 'drafting', 'withdrawn']),
  confirmed: Object.freeze([]),
  withdrawn: Object.freeze([]),
});

/** ic_job_application_events.kind CHECK values (sql/012_applications.sql). */
export const APPLICATION_EVENT_KINDS = Object.freeze(['state', 'note', 'error', 'progress']);

/**
 * States that re-arm an application for another submission. transitionUnwrapped refuses a move into any of
 * them once the durable submit marker exists (unattended submit spec v2 C2).
 */
const REARM_STATES = Object.freeze(['approved', 'drafting']);

const REDRAFT_FAILED_HELPER = 'redraftFailed';

/** Progress-event note of the durable submit marker (recordSubmitRequestSent / reserveSubmitMarker). */
export const SUBMIT_REQUEST_SENT_NOTE = 'submit_request_sent';

/**
 * pending_question.kind for an application whose final Submit control was clicked (or may have been) but
 * whose confirmation was not seen (unattended submit spec item 3; a kind, not a state: DECIDED). Never
 * resumed, never retried; the Gmail cross-check (src/apply/mail-confirm.js) or a human resolves it.
 */
export const SUBMIT_UNCONFIRMED_KIND = 'submit_unconfirmed';

/**
 * Every pending_question.kind that means "a submit request may already have reached the site": the new
 * submit_unconfirmed and the legacy post_submit_uncertain (rows parked before this change).
 */
export const UNCONFIRMED_SUBMIT_KINDS = Object.freeze([SUBMIT_UNCONFIRMED_KIND, 'post_submit_uncertain']);

/**
 * Namespace (first key) of the per-application 2-key advisory lock a worker holds for the whole run of one
 * application (unattended submit spec v2 C1, C3, C9). reconcileStale() skips a row whose lock is held.
 * A 2-key advisory lock lives in its own key space, so it never collides with a 1-key LOCK_KEY.
 */
export const APPLICATION_LOCK_NAMESPACE = 907010002;

/** Namespace of the transaction-scoped advisory lock that serializes the daily submit-cap count. */
export const SUBMIT_CAP_LOCK_NAMESPACE = 907010003;

/**
 * pending_question for a submit whose confirmation was not seen.
 * @param {string|null} pageUrl
 * @param {string} why
 */
export function submitUnconfirmedQuestion(pageUrl, why) {
  return {
    kind: SUBMIT_UNCONFIRMED_KIND,
    label: `The final Submit was sent but no confirmation was seen (${why}). This application is never resubmitted automatically. Check the site or your email; a matching confirmation email moves it to confirmed.`,
    page_url: pageUrl,
  };
}

const APPLICATION_COLS = [
  'id', 'listing_id', 'ats_type', 'apply_url', 'account_email', 'state', 'resume_doc_id', 'coverletter_doc_id',
  'resume_hash', 'coverletter_hash', 'answers', 'pending_question', 'screenshot_rel_path', 'submitted_at',
  'confirmed_at', 'approved_at', 'confirmation_ref', 'error', 'attempt', 'created_at', 'updated_at',
  // One-click apply PR A: salary_floor (spec item 1/3, sql/014_application_salary_floor.sql) is the
  // resolved compensation floor stored at creation time; review_verdict/review_findings (spec item 6) are
  // the independent headless review's own machine block, stored so the dashboard card can show why an
  // application parked instead of advancing to approved.
  'salary_floor', 'review_verdict', 'review_findings',
].join(', ');

/**
 * @typedef {Object} PendingQuestion
 * @property {string} kind 'credential' | 'question' | any other string (total classification -- an
 *   unrecognized kind is still a valid pending_question, the dashboard renders it as a generic card)
 * @property {string} [target] required when kind === 'credential'
 * @property {string} [username] required when kind === 'credential'
 * @property {string} [label] required when kind === 'question'
 * @property {string} [page_url]
 */

/**
 * `answers` jsonb shape (documented here, not enforced by a CHECK in this slice -- A14):
 * @typedef {Object} AnswerEntry
 * @property {string} value
 * @property {'bank'|'human'} source
 * @property {string} answered_at ISO timestamp
 * @typedef {Record<string, AnswerEntry>} AnswersMap canonical_key -> AnswerEntry
 */

/**
 * needs_human requires a pending_question object with a string `kind`; kind 'credential' additionally
 * requires `target` and `username`; kind 'question' additionally requires `label`. Any other kind is
 * permitted as-is (total classification: the dashboard renders an unrecognized kind as a generic card).
 * @param {unknown} pq
 */
function validatePendingQuestion(pq) {
  if (pq === null || pq === undefined || typeof pq !== 'object' || Array.isArray(pq)) {
    throw new JobSearchError('VALIDATION', 'pending_question is required (an object with a string "kind") when entering needs_human');
  }
  const obj = /** @type {Record<string, unknown>} */ (pq);
  if (typeof obj.kind !== 'string' || !obj.kind.trim()) {
    throw new JobSearchError('VALIDATION', 'pending_question.kind must be a non-empty string');
  }
  if (obj.kind === 'credential') {
    if (typeof obj.target !== 'string' || !obj.target.trim()) throw new JobSearchError('VALIDATION', 'pending_question.target is required for kind "credential"');
    if (typeof obj.username !== 'string' || !obj.username.trim()) throw new JobSearchError('VALIDATION', 'pending_question.username is required for kind "credential"');
  } else if (obj.kind === 'question') {
    if (typeof obj.label !== 'string' || !obj.label.trim()) throw new JobSearchError('VALIDATION', 'pending_question.label is required for kind "question"');
  }
}

/**
 * A listing status the apply pipeline is allowed to overwrite with 'applied': NULL (untriaged) or any
 * status in the triage group (new/maybe/shortlisted). Everything else -- already 'applied' or further
 * along (interviewing/offer), any closed status (accepted/passed/lost/skip/dead), or the system 'review'
 * status -- is left untouched by markSubmitted (A12): overwriting any of those would either be a no-op
 * disguised as a write, or a regression of state the operator (or an earlier automated pass) already set
 * deliberately. This is a total two-way split of statuses.js's PIPELINE_STATUSES plus NULL, not an
 * allow-list of "closed" statuses picked by hand -- broader and safer than the plan's literal wording,
 * which only named the closed group as an example.
 * @param {string|null} status
 */
function isPreApplicationStatus(status) {
  return status === null || STATUS_GROUPS.triage.includes(status);
}

/**
 * @param {import('pg').ClientBase} client
 * @param {{ applicationId: number, kind: 'state'|'note'|'error'|'progress', fromState?: string|null, toState?: string|null, actor: string, note?: string|null, meta?: unknown }} input
 */
async function insertApplicationEvent(client, input) {
  if (!APPLICATION_EVENT_KINDS.includes(input.kind)) {
    throw new JobSearchError('VALIDATION', `application event kind must be one of ${APPLICATION_EVENT_KINDS.join(', ')}`);
  }
  if (!EVENT_ACTORS.includes(input.actor)) {
    throw new JobSearchError('VALIDATION', `application event actor must be one of ${EVENT_ACTORS.join(', ')}`);
  }
  await client.query(
    `INSERT INTO ic_job_application_events (application_id, kind, from_state, to_state, actor, note, meta)
     VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)`,
    [
      input.applicationId, input.kind, input.fromState ?? null, input.toState ?? null, input.actor,
      input.note ?? null, input.meta !== undefined ? JSON.stringify(input.meta) : null,
    ],
  );
}

/**
 * Create a new application in state 'drafting'. Fails with a clean VALIDATION error (not a raw
 * postgres unique-violation) when an active (non-withdrawn) application already exists for the listing
 * (A6, sql/012_applications.sql's partial unique index).
 *
 * One-click apply PR A (spec item 3): resolves and stores `salary_floor` from the listing's own
 * location_norm/remote_mode via src/core/salary-floor.js's resolveFloor(), using `floors` from
 * config/auto-apply.json. Reads the listing row FOR UPDATE inside the same transaction as the insert so
 * the floor recorded on the application always reflects the listing state at the moment of creation, never
 * a value that could change underneath a concurrent caller.
 * @param {import('pg').ClientBase} client
 * @param {{ listingId: number, atsType?: string, applyUrl?: string|null, accountEmail?: string, actor?: string, note?: string|null, floors?: import('./salary-floor.js').SalaryFloors }} input
 */
export async function createApplication(client, input) {
  if (typeof input?.listingId !== 'number') throw new JobSearchError('VALIDATION', 'createApplication: listingId is required');
  const atsType = input.atsType ?? 'unknown';
  if (!ATS_TYPES.includes(atsType)) throw new JobSearchError('VALIDATION', `ats_type must be one of ${ATS_TYPES.join(', ')}`);
  const actor = input.actor ?? 'mcp';
  if (!EVENT_ACTORS.includes(actor)) throw new JobSearchError('VALIDATION', `application event actor must be one of ${EVENT_ACTORS.join(', ')}`);
  const floors = input.floors ?? loadConfig().autoApply.floors;

  return withTransaction(client, async (c) => {
    const listingRes = await c.query('SELECT location_norm, remote_mode FROM ic_job_listings WHERE id = $1 FOR UPDATE', [input.listingId]);
    if (listingRes.rowCount === 0) throw new JobSearchError('NOT_FOUND', `listing ${input.listingId} not found`);
    const salaryFloor = resolveFloor(
      { locationNorm: listingRes.rows[0].location_norm, remoteMode: listingRes.rows[0].remote_mode },
      floors,
    );
    /** @type {any} */
    let row;
    try {
      const r = await c.query(
        `INSERT INTO ic_job_applications (listing_id, ats_type, apply_url, account_email, salary_floor)
         VALUES ($1, $2, $3, $4, $5) RETURNING ${APPLICATION_COLS}`,
        [input.listingId, atsType, input.applyUrl ?? null, input.accountEmail ?? 'djwmobley@gmail.com', salaryFloor],
      );
      row = r.rows[0];
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new JobSearchError('VALIDATION', `an active application already exists for listing ${input.listingId}`, {
          details: { listing_id: input.listingId },
        });
      }
      throw err;
    }
    await insertApplicationEvent(c, { applicationId: row.id, kind: 'state', fromState: null, toState: 'drafting', actor, note: input.note ?? null });
    return row;
  });
}

/**
 * Core of every state change. Assumes it is already running inside a transaction (the caller -- transition
 * or one of its wrappers below -- opens it); does the row lock, the TRANSITIONS check, the
 * pending_question rule, the optional attempt increment / expected-from-state guard, and the single
 * atomic UPDATE + event insert.
 *
 * Exported (apply pipeline slice 7, post-review fix) for src/apply/mail-confirm.js: calling the wrapped
 * transition() from a caller that has ALREADY opened its own transaction/savepoint boundary would issue a
 * NESTED BEGIN/COMMIT -- Postgres treats the nested BEGIN as a harmless no-op WARNING, but the matching
 * COMMIT is NOT a no-op, it commits the caller's OUTER boundary early. This is the exact hazard this
 * function's own callers below (approve(), onDocumentLinked(), markSubmittedUnwrapped() via
 * markSubmitted()/markAppliedByHand()) already avoid by calling transitionUnwrapped() directly instead of
 * transition() from inside their own withTransaction() -- mail-confirm.js's confirmation path now follows
 * the identical pattern rather than introducing a second, divergent way to avoid the same bug.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {string} toState
 * @param {{ actor?: string, note?: string|null, meta?: unknown, pending_question?: unknown, error?: string|null }} opts
 * @param {{ incrementAttempt?: boolean, expectedFromState?: string|null, helperName?: string|null, extraSet?: Record<string, unknown> }} extra
 */
export async function transitionUnwrapped(client, id, toState, opts, extra = {}) {
  const { incrementAttempt = false, expectedFromState = null, helperName = null, extraSet = {} } = extra;
  const actor = opts.actor ?? 'mcp';
  if (!EVENT_ACTORS.includes(actor)) {
    throw new JobSearchError('VALIDATION', `application event actor must be one of ${EVENT_ACTORS.join(', ')}`);
  }
  const cur = await client.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1 FOR UPDATE`, [id]);
  if (cur.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
  const row = cur.rows[0];
  const fromState = row.state;

  if (expectedFromState && fromState !== expectedFromState) {
    throw new JobSearchError('VALIDATION', `${helperName}() requires application ${id} to be in state "${expectedFromState}", it is "${fromState}"`, {
      details: { from: fromState, expected: expectedFromState },
    });
  }
  const allowed = TRANSITIONS[fromState] ?? [];
  if (!allowed.includes(toState)) {
    throw new JobSearchError('VALIDATION', `cannot transition application ${id} from "${fromState}" to "${toState}"`, {
      details: { from: fromState, to: toState },
    });
  }
  if (fromState === 'failed' && toState === 'drafting' && helperName !== REDRAFT_FAILED_HELPER) {
    throw new JobSearchError('VALIDATION', `cannot transition application ${id} from "failed" to "drafting" except through redraftFailed()`, {
      details: { from: fromState, to: toState },
    });
  }
  // Unattended submit spec v2 C2: once a final Submit control may have been clicked for this application
  // (the durable submit marker, ANY attempt), nothing may move it back toward another submission. Resume,
  // Retry, the automatic credential sweeps, and a re-draft all enter 'approved' or 'drafting', so this one
  // check under the row lock covers every one of them; the row stays where it is (needs_human or failed).
  if (REARM_STATES.includes(toState) && await hasSubmitRequestSentEver(client, id)) {
    throw new JobSearchError('VALIDATION', `application ${id} already had a submit request sent; it is never re-armed for another submission (already submitted, unconfirmed)`, {
      details: { from: fromState, to: toState, reason: 'submit_request_sent' },
    });
  }

  let pendingQuestion = row.pending_question;
  if (toState === 'needs_human') {
    validatePendingQuestion(opts.pending_question);
    pendingQuestion = opts.pending_question;
  } else if (fromState === 'needs_human') {
    pendingQuestion = null;
  }

  const error = opts.error !== undefined ? opts.error : row.error;
  const attempt = incrementAttempt ? row.attempt + 1 : row.attempt;

  // submitted_at/confirmed_at are populated here as a natural side effect of entering those states and
  // are never cleared once set. Unlike those two, approved_at is deliberately NOT touched by this slice
  // (A5: "populated at Approve by a later slice; schema ships now") -- the column exists so a later
  // slice's Approve action has somewhere to write it, but nothing in this file ever sets it.
  const submittedAt = toState === 'submitted' ? new Date() : row.submitted_at;
  const confirmedAt = toState === 'confirmed' ? new Date() : row.confirmed_at;

  const setSql = ['state = $2', 'pending_question = $3::jsonb', 'error = $4', 'attempt = $5', 'submitted_at = $6', 'confirmed_at = $7', 'updated_at = now()'];
  const params = /** @type {unknown[]} */ ([
    id, toState, pendingQuestion !== null && pendingQuestion !== undefined ? JSON.stringify(pendingQuestion) : null, error, attempt, submittedAt, confirmedAt,
  ]);
  for (const [col, val] of Object.entries(extraSet)) {
    params.push(val);
    setSql.push(`${col} = $${params.length}`);
  }
  const r = await client.query(`UPDATE ic_job_applications SET ${setSql.join(', ')} WHERE id = $1 RETURNING ${APPLICATION_COLS}`, params);
  await insertApplicationEvent(client, { applicationId: id, kind: 'state', fromState, toState, actor, note: opts.note ?? null, meta: opts.meta });
  return r.rows[0];
}

/**
 * General-purpose transition, validated against the frozen TRANSITIONS map. Runs inside its own
 * transaction with `SELECT ... FOR UPDATE` on the application row; writes the row update and exactly one
 * `ic_job_application_events` row (kind 'state') atomically (A9).
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {string} toState
 * @param {{ actor?: string, note?: string|null, meta?: unknown, pending_question?: unknown, error?: string|null }} [opts]
 */
export async function transition(client, id, toState, opts = {}) {
  return withTransaction(client, (c) => transitionUnwrapped(c, id, toState, opts, {}));
}

/**
 * Closed set of reasons withdrawApplication() refuses with. Every refusal names exactly one of these.
 *   submission_in_flight  state is submitting: a worker is driving a form right now
 *   lease_held            an open (unclosed, unexpired) Easy Apply lease exists for the application
 *   apply_running         the dashboard's apply runner child process is running this application
 *   chain_running         a one-click apply chain (resume -> review -> approve -> apply) is in flight
 *   awaiting_submit       a filled LinkedIn Easy Apply form is open in a tab; Abandon closes the tab too
 *   terminal              confirmed: the employer acknowledged it; nothing to withdraw in the tracker
 *   unknown_state         a state this module does not know (default branch)
 */
export const WITHDRAW_REFUSAL_REASONS = Object.freeze([
  'submission_in_flight', 'lease_held', 'apply_running', 'chain_running', 'awaiting_submit', 'terminal', 'unknown_state',
]);

/** @type {Readonly<Record<string, string>>} */
const WITHDRAW_REFUSAL_MESSAGES = Object.freeze({
  submission_in_flight: 'A submission is in progress for this application. Wait for it to finish, then withdraw.',
  lease_held: 'An Easy Apply session still holds this application. Wait for it to finish, then withdraw.',
  apply_running: 'The apply runner is working on this application right now. Wait for it to finish, then withdraw.',
  chain_running: 'Apply now is still drafting this application. Wait for it to finish, then withdraw.',
  awaiting_submit: 'This Easy Apply form is open in a LinkedIn tab. Use Abandon on its card, which also closes the tab.',
  terminal: 'This application is confirmed; it cannot be withdrawn from the tracker.',
  unknown_state: 'This application is in a state the dashboard does not recognize, so it was not withdrawn.',
});

/**
 * Total classification of a withdraw request (dashboard Withdraw button). Every input maps to exactly one
 * branch; anything unrecognized falls to the refusing default. Order matters: a held lease or a live apply
 * run refuses before the state is even read (the state alone cannot prove no worker is attached), except
 * that an already-withdrawn row is always an idempotent noop.
 * @param {{ state?: unknown, pending_question?: any }} row
 * @param {{ leaseHeld?: boolean, applyRunning?: boolean, chainRunning?: boolean }} [ctx]
 * @returns {{ action: 'withdraw' } | { action: 'noop' } | { action: 'refuse', reason: string, message: string }}
 */
export function classifyWithdraw(row, ctx = {}) {
  /** @param {string} reason */
  const refuse = (reason) => ({ action: /** @type {const} */ ('refuse'), reason, message: WITHDRAW_REFUSAL_MESSAGES[reason] });
  const state = row && typeof row.state === 'string' ? row.state : null;
  if (state === 'withdrawn') return { action: 'noop' };
  if (ctx.leaseHeld) return refuse('lease_held');
  if (ctx.applyRunning) return refuse('apply_running');
  switch (state) {
    case 'drafting':
      return ctx.chainRunning ? refuse('chain_running') : { action: 'withdraw' };
    case 'docs_ready':
    case 'approved':
    case 'submitted':
    case 'failed':
      return { action: 'withdraw' };
    case 'needs_human': {
      const pq = row.pending_question;
      return pq && typeof pq === 'object' && pq.kind === 'awaiting_submit' ? refuse('awaiting_submit') : { action: 'withdraw' };
    }
    case 'submitting':
      return refuse('submission_in_flight');
    case 'confirmed':
      return refuse('terminal');
    default:
      return refuse('unknown_state');
  }
}

/**
 * Withdraw an application from the dashboard. One transaction: locks the row, checks for an open Easy
 * Apply lease, classifies (classifyWithdraw above), and only on 'withdraw' moves the row through
 * transitionUnwrapped (the TRANSITIONS check and exactly one 'state' event with actor and note), guarded by
 * expectedFromState so a concurrent move between the read and the write is rejected, never overwritten.
 * The in-process signals (apply runner, Apply now chain) are passed in by the route because only the
 * dashboard process knows them.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ actor?: string, note?: string|null, applyRunning?: boolean, chainRunning?: boolean }} [opts]
 * @returns {Promise<{ outcome: 'withdrawn'|'already_withdrawn', row: any } | { outcome: 'refused', reason: string, message: string, state: unknown }>}
 */
export async function withdrawApplication(client, id, opts = {}) {
  const actor = opts.actor ?? 'dashboard';
  const note = typeof opts.note === 'string' && opts.note.trim() ? opts.note.trim() : 'withdrawn from the dashboard';
  return withTransaction(client, async (c) => {
    const cur = await c.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1 FOR UPDATE`, [id]);
    if (cur.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
    const row = cur.rows[0];
    const lease = await c.query('SELECT 1 FROM ic_easy_apply_leases WHERE application_id = $1 AND closed_at IS NULL AND expires_at > now() LIMIT 1', [id]);
    const verdict = classifyWithdraw(row, { leaseHeld: (lease.rowCount ?? 0) > 0, applyRunning: opts.applyRunning, chainRunning: opts.chainRunning });
    if (verdict.action === 'noop') return { outcome: /** @type {const} */ ('already_withdrawn'), row };
    if (verdict.action === 'refuse') return { outcome: /** @type {const} */ ('refused'), reason: verdict.reason, message: verdict.message, state: row.state };
    const updated = await transitionUnwrapped(c, id, 'withdrawn', { actor, note }, { expectedFromState: row.state, helperName: 'withdrawApplication' });
    // A submitted application carries the 5-day "no confirmation yet" nudge (markSubmittedUnwrapped);
    // once withdrawn it must not fire. Cancelled in the same transaction; done/cancelled rows are left
    // alone. A linked calendar event is NOT deleted inside this transaction: the row keeps its
    // calendar_event_id, which is the pending-cleanup record cleanupWithdrawnNudgeCalendar() (below)
    // acts on after the commit, so a Google failure can never roll back or block the withdraw.
    await c.query(
      `UPDATE ic_followups SET status = 'cancelled', updated_at = now() WHERE created_from = $1 AND status IN ('open', 'snoozed')`,
      [`${APPLY_NUDGE_PREFIX}${id}`],
    );
    return { outcome: /** @type {const} */ ('withdrawn'), row: updated };
  });
}

/**
 * Delete the Google Calendar events still linked to the cancelled 5-day nudges of withdrawn
 * applications. Runs OUTSIDE any withdraw transaction (the dashboard withdraw route calls it after the
 * commit, scoped to one application; bin/remind.js's daily follow-ups pass calls it unscoped as the
 * retry). The pending-cleanup record is the nudge row itself: status 'cancelled', a non-null
 * calendar_event_id, created_from 'apply-nudge:<id>', and that application in state 'withdrawn'. A
 * successful delete clears calendar_event_id (only if it still holds the same id); any failure leaves
 * it in place for the next pass. Never throws for a calendar problem: an unavailable calendar (not
 * configured, or a Google token that needs re-authorizing) or a failed delete becomes a warning.
 * The calendar getter is only called when at least one event is pending, so a withdraw with no linked
 * event never touches Google.
 * @param {import('pg').ClientBase} client
 * @param {(() => Promise<import('./followups.js').CalendarDeps|null>)|null|undefined} getCalendar
 * @param {{ applicationId?: number }} [opts]
 * @returns {Promise<{ pending: number, deleted: { followup_id: number, event_id: string }[], failed: { followup_id: number, event_id: string, message: string }[], warnings: string[] }>}
 */
export async function cleanupWithdrawnNudgeCalendar(client, getCalendar, opts = {}) {
  /** @type {unknown[]} */
  const params = [APPLY_NUDGE_PREFIX];
  let scope = '';
  if (opts.applicationId !== undefined) {
    params.push(opts.applicationId);
    scope = ` AND a.id = $${params.length}`;
  }
  const r = await client.query(
    `SELECT f.id, f.calendar_event_id
       FROM ic_followups f
       JOIN ic_job_applications a ON f.created_from = $1 || a.id::text
      WHERE a.state = 'withdrawn' AND f.status = 'cancelled' AND f.calendar_event_id IS NOT NULL${scope}
      ORDER BY f.id`,
    params,
  );
  /** @type {{ followup_id: number, event_id: string }[]} */
  const deleted = [];
  /** @type {{ followup_id: number, event_id: string, message: string }[]} */
  const failed = [];
  /** @type {string[]} */
  const warnings = [];
  const pending = r.rows.map((row) => ({ followup_id: Number(row.id), event_id: String(row.calendar_event_id) }));
  if (pending.length === 0) return { pending: 0, deleted, failed, warnings };

  /** @type {import('./followups.js').CalendarDeps|null} */
  let calendar = null;
  /** @type {string|null} */
  let unavailableWhy = null;
  try {
    calendar = getCalendar ? await getCalendar() : null;
    if (!calendar) unavailableWhy = getCalendar ? 'Google auth may need re-authorizing' : 'calendar not configured';
  } catch (err) {
    unavailableWhy = errMessage(err);
  }
  if (!calendar) {
    for (const p of pending) failed.push({ ...p, message: unavailableWhy ?? 'calendar unavailable' });
    warnings.push(`calendar unavailable (${unavailableWhy}): ${pending.length} calendar event${pending.length === 1 ? '' : 's'} on withdrawn nudges left in place; will retry on the next follow-ups pass`);
    return { pending: pending.length, deleted, failed, warnings };
  }
  for (const p of pending) {
    try {
      await calendar.deleteEvent(p.event_id);
      await client.query(
        'UPDATE ic_followups SET calendar_event_id = NULL, updated_at = now() WHERE id = $1 AND calendar_event_id = $2',
        [p.followup_id, p.event_id],
      );
      deleted.push(p);
    } catch (err) {
      const message = errMessage(err);
      failed.push({ ...p, message });
      warnings.push(`calendar event ${p.event_id} (follow-up ${p.followup_id}) not deleted: ${message}; will retry on the next follow-ups pass`);
    }
  }
  return { pending: pending.length, deleted, failed, warnings };

  /** @param {unknown} err */
  function errMessage(err) {
    const msg = err && typeof err === 'object' && 'message' in err ? String(/** @type {{ message: unknown }} */ (err).message) : String(err);
    return msg.slice(0, 200);
  }
}

/**
 * needs_human -> approved ("Resume" in the dashboard credential/question prompt), incrementing `attempt`.
 * Rejects with VALIDATION if the application is not currently in needs_human (rather than silently
 * falling through to TRANSITIONS' own less specific rejection).
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ actor?: string, note?: string|null, meta?: unknown }} [opts]
 */
export async function resume(client, id, opts = {}) {
  return withTransaction(client, (c) => transitionUnwrapped(c, id, 'approved', opts, {
    incrementAttempt: true, expectedFromState: 'needs_human', helperName: 'resume',
  }));
}

/**
 * Partial-draft gate (resume gate R3), run inside the caller's transaction AFTER the row lock so a Next
 * click recorded while the caller waited is seen. `policy`:
 *   undefined       no check (returns whether the marker is set)
 *   'refuse'        an automatic caller: marker set -> VALIDATION, details.reason 'requires_human_retry'
 *   'require_ack'   a human caller: marker set and not acknowledged -> VALIDATION, details.reason
 *                   'partial_draft_ack_required'
 * @param {import('pg').ClientBase} c already inside a transaction
 * @param {number} id
 * @param {'refuse'|'require_ack'|undefined} policy
 * @param {boolean} acknowledged
 * @returns {Promise<boolean>} whether the marker is set
 */
async function partialDraftGateLocked(c, id, policy, acknowledged) {
  await c.query('SELECT id FROM ic_job_applications WHERE id = $1 FOR UPDATE', [id]);
  const marked = await hasAssistedNextClickEver(c, id);
  if (!marked || !policy) return marked;
  if (policy === 'refuse') {
    throw new JobSearchError('VALIDATION', `application ${id} had an assisted Next click; only a human can resume it`, {
      details: { application_id: id, reason: 'requires_human_retry' },
    });
  }
  if (!acknowledged) {
    throw new JobSearchError('VALIDATION', PARTIAL_DRAFT_WARNING, { details: { application_id: id, reason: 'partial_draft_ack_required' } });
  }
  return marked;
}

/**
 * failed -> approved ("Retry" in the dashboard), incrementing `attempt`. Rejects with VALIDATION if the
 * application is not currently 'failed'. `partialDraftPolicy` (resume gate R3): the dashboard passes
 * 'require_ack' (with `acknowledgePartialDraft` from the request), the CLI re-drive passes 'refuse'; the
 * check runs under the row lock, and an acknowledged retry records it in the event's note and meta.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ actor?: string, note?: string|null, meta?: unknown, partialDraftPolicy?: 'refuse'|'require_ack', acknowledgePartialDraft?: boolean, exclusionConfig?: import('../apply/exclusions.js').ExclusionConfig, configDir?: string }} [opts]
 */
export async function retry(client, id, opts = {}) {
  const { partialDraftPolicy, acknowledgePartialDraft, exclusionConfig, configDir, ...transitionOpts } = opts;
  return withTransaction(client, async (c) => {
    // Same blocker check approve() runs: a repost, applied listing or blocked employer refuses the retry.
    const cur = await c.query('SELECT listing_id FROM ic_job_applications WHERE id = $1', [id]);
    if (cur.rowCount > 0) {
      const blockers = await checkApplicationBlockers(c, { id, listing_id: cur.rows[0].listing_id }, { config: exclusionConfig, configDir });
      if (blockers.blocked) {
        throw new JobSearchError('VALIDATION', `retry() blocked: ${blockers.blockedReason}`, { details: { application_id: id, reason: blockers.blockedReason } });
      }
    }
    const ack = acknowledgePartialDraft === true;
    const marked = await partialDraftGateLocked(c, id, partialDraftPolicy, ack);
    const withAck = marked && partialDraftPolicy === 'require_ack'
      ? {
        ...transitionOpts,
        note: `${transitionOpts.note ?? 'retried'}; human acknowledged a possible partial draft on the site`,
        meta: { ...(transitionOpts.meta && typeof transitionOpts.meta === 'object' ? transitionOpts.meta : {}), partial_draft: true, partial_draft_acknowledged: ack },
      }
      : transitionOpts;
    return transitionUnwrapped(c, id, 'approved', withAck, { incrementAttempt: true, expectedFromState: 'failed', helperName: 'retry' });
  });
}

/**
 * failed -> drafting, for an explicit human-requested redraft only (never approved: the morning approved
 * driver submits approved rows). Clears the resume link and its review verdict so the redraft must link a
 * freshly rendered DOCX. The submit-marker guard in transitionUnwrapped still applies (drafting re-arms).
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ actor?: string, note?: string|null }} [opts]
 */
export async function redraftFailed(client, id, opts = {}) {
  return withTransaction(client, async (c) => transitionUnwrapped(c, id, 'drafting', {
    actor: opts.actor, note: opts.note ?? 'redraft requested from failed',
  }, {
    expectedFromState: 'failed', helperName: REDRAFT_FAILED_HELPER,
    extraSet: { resume_doc_id: null, review_verdict: null, review_findings: null },
  }));
}

/**
 * transition() that first refuses, under the row lock, an application carrying the durable A10 marker
 * (resume gate R3). For automatic re-drives (bin/auto-apply.js) that move a row toward submission.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {string} toState
 * @param {{ actor?: string, note?: string|null, meta?: unknown, pending_question?: unknown, error?: string|null }} [opts]
 */
export async function transitionRefusingPartialDraft(client, id, toState, opts = {}) {
  return withTransaction(client, async (c) => {
    await partialDraftGateLocked(c, id, 'refuse', false);
    return transitionUnwrapped(c, id, toState, opts, {});
  });
}

/**
 * Reacts to a document being linked to a listing (A11). A strict no-op -- `{ ignored: true, reason }` --
 * unless an application for that listing exists AND is currently 'drafting': never overwrites doc links
 * after drafting (protects the DOCX hash the Approve step will compare against later), and never acts on
 * a listing with no application at all or one that has moved on/been withdrawn.
 *
 * Cross-listing integrity: verifies the referenced ic_job_documents row's own listing_id equals the
 * application's listing_id before linking, so a caller cannot (accidentally or otherwise) attach a
 * document that belongs to a different listing's resume/cover-letter to this application.
 *
 * Interactive-use only (one-click apply PR A spec item 4): this always targets the listing's most recent
 * non-withdrawn application, never a specific application id -- see onDocumentLinkedForApplication() below
 * for the application-scoped path render_doc uses when a headless run supplies applicationId. The partial
 * unique index (sql/012) makes more than one 'drafting' application for a listing structurally impossible
 * today, but this logs a warning rather than silently picking one if that invariant is ever violated (e.g.
 * a future schema change loosens the constraint) -- never a hard failure, since the caller's own document
 * link already succeeded and must not be undone by a defensive check.
 * @param {import('pg').ClientBase} client
 * @param {number} listingId
 * @param {'resume'|'coverletter'|string} docKind
 * @param {number} docId
 * @param {{ actor?: string, log?: (fields: Record<string, string|number|boolean|null>) => void }} [opts]
 */
export async function onDocumentLinked(client, listingId, docKind, docId, opts = {}) {
  const actor = opts.actor ?? 'mcp';
  const warn = opts.log ?? ((f) => defaultLog.warn(f));
  return withTransaction(client, async (c) => {
    const appRes = await c.query(
      `SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE listing_id = $1 AND state <> 'withdrawn' ORDER BY id DESC LIMIT 1 FOR UPDATE`,
      [listingId],
    );
    if (appRes.rowCount === 0) return { ignored: true, reason: 'no_application' };
    const app = appRes.rows[0];
    if (app.state !== 'drafting') return { ignored: true, reason: 'not_drafting' };
    if (docKind !== 'resume' && docKind !== 'coverletter') return { ignored: true, reason: 'unsupported_doc_kind' };

    const draftingCount = await c.query(`SELECT count(*)::int AS n FROM ic_job_applications WHERE listing_id = $1 AND state = 'drafting'`, [listingId]);
    if (Number(draftingCount.rows[0].n) > 1) {
      warn({ evt: 'multiple_drafting_applications_for_listing', listing_id: listingId, count: Number(draftingCount.rows[0].n), linked_application_id: app.id });
    }

    const docRes = await c.query('SELECT listing_id FROM ic_job_documents WHERE id = $1', [docId]);
    if (docRes.rowCount === 0) throw new JobSearchError('VALIDATION', `document ${docId} not found`);
    const docListingId = Number(docRes.rows[0].listing_id);
    if (docListingId !== Number(listingId)) {
      throw new JobSearchError('VALIDATION', `document ${docId} belongs to listing ${docListingId}, not listing ${listingId}`, {
        details: { document_listing_id: docListingId, listing_id: listingId },
      });
    }

    const col = docKind === 'resume' ? 'resume_doc_id' : 'coverletter_doc_id';
    // A review verdict belongs to the resume document it reviewed: linking a DIFFERENT resume invalidates it in the
    // same UPDATE (a stale PASS must never approve an unreviewed resume). Cover-letter links and relinking the same
    // resume id keep it. SET expressions read the pre-update row, so the CASE compares old vs new document id.
    const clearReview = docKind === 'resume'
      ? ', review_verdict = CASE WHEN resume_doc_id IS NOT DISTINCT FROM $2 THEN review_verdict END, review_findings = CASE WHEN resume_doc_id IS NOT DISTINCT FROM $2 THEN review_findings END'
      : '';
    await c.query(`UPDATE ic_job_applications SET ${col} = $2${clearReview}, updated_at = now() WHERE id = $1`, [app.id, docId]);

    if (docKind === 'resume') {
      const updated = await transitionUnwrapped(c, app.id, 'docs_ready', { actor, note: `resume linked (document ${docId})` }, {});
      return { ignored: false, application: updated };
    }
    const refreshed = await c.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1`, [app.id]);
    return { ignored: false, application: refreshed.rows[0] };
  });
}

/**
 * Application-scoped counterpart to onDocumentLinked() above (one-click apply PR A spec item 4, "critical"
 * adversary finding 1): links a document to ONE SPECIFIC application, never "whichever application is most
 * recent for the listing" -- the headless resume runner always knows exactly which application it is
 * drafting for and must never let a race (a second application created for the same listing between the
 * runner starting and render_doc completing) silently attach its resume to the wrong row.
 *
 * Verifies the application's own listing_id equals the caller-supplied listingId (defense in depth: a
 * caller that mismatches applicationId/listingId gets a clear VALIDATION error, not a document linked to
 * the wrong listing's application) and, like onDocumentLinked, that the referenced document's own
 * listing_id also matches.
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 * @param {number} listingId
 * @param {'resume'|'coverletter'|string} docKind
 * @param {number} docId
 * @param {{ actor?: string }} [opts]
 */
export async function onDocumentLinkedForApplication(client, applicationId, listingId, docKind, docId, opts = {}) {
  const actor = opts.actor ?? 'mcp';
  return withTransaction(client, async (c) => {
    const appRes = await c.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1 FOR UPDATE`, [applicationId]);
    if (appRes.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${applicationId} not found`);
    const app = appRes.rows[0];
    if (Number(app.listing_id) !== Number(listingId)) {
      throw new JobSearchError('VALIDATION', `application ${applicationId} belongs to listing ${app.listing_id}, not listing ${listingId}`, {
        details: { application_listing_id: app.listing_id, listing_id: listingId },
      });
    }
    if (app.state !== 'drafting') return { ignored: true, reason: 'not_drafting' };
    if (docKind !== 'resume' && docKind !== 'coverletter') return { ignored: true, reason: 'unsupported_doc_kind' };

    const docRes = await c.query('SELECT listing_id FROM ic_job_documents WHERE id = $1', [docId]);
    if (docRes.rowCount === 0) throw new JobSearchError('VALIDATION', `document ${docId} not found`);
    const docListingId = Number(docRes.rows[0].listing_id);
    if (docListingId !== Number(listingId)) {
      throw new JobSearchError('VALIDATION', `document ${docId} belongs to listing ${docListingId}, not listing ${listingId}`, {
        details: { document_listing_id: docListingId, listing_id: listingId },
      });
    }

    const col = docKind === 'resume' ? 'resume_doc_id' : 'coverletter_doc_id';
    // A review verdict belongs to the resume document it reviewed: linking a DIFFERENT resume invalidates it in the
    // same UPDATE (a stale PASS must never approve an unreviewed resume). Cover-letter links and relinking the same
    // resume id keep it. SET expressions read the pre-update row, so the CASE compares old vs new document id.
    const clearReview = docKind === 'resume'
      ? ', review_verdict = CASE WHEN resume_doc_id IS NOT DISTINCT FROM $2 THEN review_verdict END, review_findings = CASE WHEN resume_doc_id IS NOT DISTINCT FROM $2 THEN review_findings END'
      : '';
    await c.query(`UPDATE ic_job_applications SET ${col} = $2${clearReview}, updated_at = now() WHERE id = $1`, [app.id, docId]);

    if (docKind === 'resume') {
      const updated = await transitionUnwrapped(c, app.id, 'docs_ready', { actor, note: `resume linked (document ${docId})` }, {});
      return { ignored: false, application: updated };
    }
    const refreshed = await c.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1`, [app.id]);
    return { ignored: false, application: refreshed.rows[0] };
  });
}

/**
 * Core of markSubmitted() (below) and markAppliedByHand() (apply pipeline slice 5): both need the SAME
 * "transition to submitted + conditionally mark the listing applied" logic to run inside ONE already-open
 * transaction (markAppliedByHand additionally validates its own from-state before this runs) -- the same
 * "call the *Unwrapped core directly, never the withTransaction-wrapped export, from inside an existing
 * transaction" pattern approve() above uses for the identical reason (a nested BEGIN would otherwise
 * silently create a savepoint-less sub-transaction and break atomicity).
 * @param {import('pg').ClientBase} client already inside a transaction
 * @param {number} id
 * @param {{ confirmationRef?: string|null, actor?: string, note?: string|null, meta?: unknown }} opts
 */
async function markSubmittedUnwrapped(client, id, opts) {
  const actor = opts.actor ?? 'apply';
  const row = await transitionUnwrapped(client, id, 'submitted', { actor, note: opts.note, meta: opts.meta }, {
    extraSet: { confirmation_ref: opts.confirmationRef ?? null },
  });
  const listingRes = await client.query('SELECT status, company, title FROM ic_job_listings WHERE id = $1', [row.listing_id]);
  const currentStatus = listingRes.rowCount ? listingRes.rows[0].status : null;
  if (isPreApplicationStatus(currentStatus)) {
    await applyMark(client, { id: row.listing_id, status: 'applied' }, { now: new Date(), explicit: true, actor: 'apply' });
  } else {
    await insertApplicationEvent(client, {
      applicationId: id, kind: 'note', actor,
      note: `listing status left at "${currentStatus}" (not pre-application); not overwritten with "applied"`,
    });
  }

  // Apply pipeline slice 7, amended spec (decision 5): the 5-day nudge is created UNCONDITIONALLY on
  // every submitted transition -- this is the documented mitigation for the mail classifier's sender/
  // keyword-query blind spot (src/apply/mail-confirm.js): if the classifier never sees the confirmation
  // mail, the nudge still fires. Runs inside the SAME transaction as the transition above (this function
  // is always called from within an open transaction -- see markSubmitted()/markAppliedByHand() below --
  // so there is never a window where an application is 'submitted' without its nudge already existing).
  // The state machine guarantees this fires at most once per application (see TRANSITIONS: 'submitted'
  // has no outgoing edge back to 'submitting', so an application reaches 'submitted' at most once in its
  // lifetime), so no de-duplication guard is needed here.
  const listingRow = listingRes.rowCount ? listingRes.rows[0] : null;
  const company = listingRow && listingRow.company ? String(listingRow.company) : null;
  const title = listingRow && listingRow.title ? String(listingRow.title) : null;
  const dueAt = new Date(/** @type {Date} */ (row.submitted_at).getTime() + APPLY_NUDGE_DAYS * 24 * 60 * 60 * 1000);
  await createFollowup(client, {
    contact: company ?? 'Unknown company',
    org: company ?? null,
    listing_id: row.listing_id,
    due_at: dueAt.toISOString(),
    channel: 'other',
    action: `Check application status${title ? ` for ${title}` : ''}: no confirmation email received within ${APPLY_NUDGE_DAYS} days of submitting.`,
    notify: ['email'],
    created_from: `${APPLY_NUDGE_PREFIX}${id}`,
  });

  return row;
}

/**
 * submitting -> submitted (A12). After the state transition, updates the listing's own status to
 * 'applied' via the same applyMark() helper the dashboard uses (actor 'apply', explicit: true) -- but
 * ONLY when the listing's current status is a pre-application status (see isPreApplicationStatus above).
 * When it is not, the listing status is left untouched and a 'note' event records why, rather than
 * silently doing nothing or silently overwriting operator-set state.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ confirmationRef?: string|null, actor?: string, note?: string|null, meta?: unknown }} [opts]
 */
export async function markSubmitted(client, id, opts = {}) {
  return withTransaction(client, (c) => markSubmittedUnwrapped(c, id, opts));
}

/**
 * Records the durable "submit_request_sent" marker (apply pipeline slice 5, amended spec: "Record a
 * submit_request_sent event BEFORE the final submit POST leaves. Any abort/crash after that event ->
 * needs_human, NEVER a retryable failed (duplicate-application guard)"). A plain 'progress' event
 * (APPLICATION_EVENT_KINDS already includes it), written on its own -- NOT wrapped in withTransaction --
 * so the write commits immediately and independently of whatever happens next in the worker: a hard crash
 * a millisecond after this call still leaves the durable row behind for hasSubmitRequestSentThisAttempt()/
 * reconcileStale() to find on the next process start. Called by src/apply/worker.js immediately before an
 * adapter's final submit click.
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 */
export async function recordSubmitRequestSent(client, applicationId) {
  // One statement (so one implicit transaction): the marker row (sql/020, at most one per application) and
  // the event commit together. The unattended submit path uses reserveSubmitMarker() below instead, which
  // also refuses when the marker already exists or the daily submit cap is used up.
  await client.query(
    `WITH m AS (
       INSERT INTO ic_job_submit_markers (application_id, ats_type, day)
       SELECT id, ats_type, (now() AT TIME ZONE 'UTC')::date FROM ic_job_applications WHERE id = $1
       ON CONFLICT (application_id) DO NOTHING
     )
     INSERT INTO ic_job_application_events (application_id, kind, actor, note) VALUES ($1, 'progress', 'apply', '${SUBMIT_REQUEST_SENT_NOTE}')`,
    [applicationId],
  );
}

/**
 * UTC budget day, the same rule src/core/budget.js budgetDay uses for every other daily cap.
 * @param {Date} now
 */
function utcDay(now) {
  return now.toISOString().slice(0, 10);
}

/**
 * Atomic submit marker and daily-cap slot (unattended submit spec v2 C1 + C3). ONE transaction, committed
 * before the caller clicks: a transaction-scoped advisory lock serializes the cap count, the count of
 * today's markers is compared with `dailyCap`, and the marker row is inserted with ON CONFLICT DO NOTHING
 * (sql/020's primary key on application_id is the statement only one caller can win). The
 * 'submit_request_sent' event is written in the same transaction. Total: every input maps to one result,
 * and the caller clicks ONLY on { ok: true }.
 *   cap_invalid     dailyCap is not a positive integer (fail closed)
 *   cap_exhausted   today's markers already reach dailyCap (nothing written)
 *   marker_exists   a marker already exists for this application, from any attempt (nothing written)
 * @param {import('pg').ClientBase} client
 * @param {{ applicationId: number, dailyCap: unknown, now?: Date }} o
 * @returns {Promise<{ ok: true, used: number } | { ok: false, reason: 'cap_invalid'|'cap_exhausted'|'marker_exists', used: number|null }>}
 */
export async function reserveSubmitMarker(client, o) {
  const now = o.now ?? new Date();
  const cap = o.dailyCap;
  if (typeof cap !== 'number' || !Number.isInteger(cap) || cap < 1) return { ok: false, reason: 'cap_invalid', used: null };
  return withTransaction(client, async (c) => {
    await c.query('SELECT pg_advisory_xact_lock($1::int, $2::int)', [SUBMIT_CAP_LOCK_NAMESPACE, 0]);
    const day = utcDay(now);
    const usedRes = await c.query('SELECT count(*)::int AS n FROM ic_job_submit_markers WHERE day = $1::date', [day]);
    const used = Number(usedRes.rows[0].n);
    if (used >= cap) return { ok: /** @type {const} */ (false), reason: /** @type {const} */ ('cap_exhausted'), used };
    const ins = await c.query(
      `INSERT INTO ic_job_submit_markers (application_id, ats_type, day)
       SELECT id, ats_type, $2::date FROM ic_job_applications WHERE id = $1
       ON CONFLICT (application_id) DO NOTHING RETURNING application_id`,
      [o.applicationId, day],
    );
    if ((ins.rowCount ?? 0) === 0) return { ok: /** @type {const} */ (false), reason: /** @type {const} */ ('marker_exists'), used };
    await c.query(
      `INSERT INTO ic_job_application_events (application_id, kind, actor, note, meta) VALUES ($1, 'progress', 'apply', $2, $3::jsonb)`,
      [o.applicationId, SUBMIT_REQUEST_SENT_NOTE, JSON.stringify({ day, cap_used: used + 1, daily_cap: cap })],
    );
    return { ok: /** @type {const} */ (true), used: used + 1 };
  });
}

/**
 * How many submit markers (unattended or legacy) were reserved on the UTC day of `now`.
 * @param {import('pg').ClientBase} client
 * @param {Date} [now]
 */
export async function submitMarkersToday(client, now = new Date()) {
  const r = await client.query('SELECT count(*)::int AS n FROM ic_job_submit_markers WHERE day = $1::date', [utcDay(now)]);
  return Number(r.rows[0].n);
}

/**
 * The durable submit marker for ANY attempt (unattended submit spec v2 C2): a 'submit_request_sent' event
 * or a sql/020 marker row. Neither is ever updated or deleted by a production path, so nothing a
 * transition does can clear it. hasSubmitRequestSentThisAttempt() stays only for per-attempt questions.
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 * @returns {Promise<boolean>}
 */
export async function hasSubmitRequestSentEver(client, applicationId) {
  const r = await client.query(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM ic_job_application_events WHERE application_id = $1 AND kind = 'progress' AND note = $2)
        OR EXISTS (SELECT 1 FROM ic_job_submit_markers WHERE application_id = $1)`,
    [applicationId, SUBMIT_REQUEST_SENT_NOTE],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * SQL predicate (ic_job_applications aliased `alias`) true when the application carries the durable submit
 * marker from any attempt. For list routes that show "already submitted (unconfirmed)" (C8).
 * @param {string} alias
 */
export function submitMarkerSql(alias) {
  return `(EXISTS (SELECT 1 FROM ic_job_submit_markers sm WHERE sm.application_id = ${alias}.id) OR EXISTS (SELECT 1 FROM ic_job_application_events sme WHERE sme.application_id = ${alias}.id AND sme.kind = 'progress' AND sme.note = '${SUBMIT_REQUEST_SENT_NOTE}'))`;
}

/**
 * One-click apply PR A: a standalone note/error/progress application event with no state transition,
 * for the resume/review runners (src/dashboard/resume-runner.js, src/dashboard/review-runner.js) to log
 * precheck failures, the spawned CLI's own result JSON (cost/turns/is_error/session_id), and
 * HEADLESS_ABORT reasons -- the same "own INSERT, not routed through transitionUnwrapped" pattern
 * recordSubmitRequestSent() above already establishes for a durable, transition-independent event.
 * @param {import('pg').ClientBase} client
 * @param {{ applicationId: number, kind: 'note'|'error'|'progress', actor?: string, note?: string|null, meta?: unknown }} input
 */
export async function recordApplicationEvent(client, input) {
  if (!APPLICATION_EVENT_KINDS.includes(input.kind)) {
    throw new JobSearchError('VALIDATION', `application event kind must be one of ${APPLICATION_EVENT_KINDS.join(', ')}`);
  }
  const actor = input.actor ?? 'apply';
  if (!EVENT_ACTORS.includes(actor)) {
    throw new JobSearchError('VALIDATION', `application event actor must be one of ${EVENT_ACTORS.join(', ')}`);
  }
  await client.query(
    `INSERT INTO ic_job_application_events (application_id, kind, actor, note, meta) VALUES ($1, $2, $3, $4, $5::jsonb)`,
    [input.applicationId, input.kind, actor, input.note ?? null, input.meta !== undefined ? JSON.stringify(input.meta) : null],
  );
}

/** Timezone of the "local day" recordDeferral dedups on (the operator's day, like every report). */
export const DEFERRAL_DAY_TIMEZONE = 'America/Chicago';

/**
 * Visible deferral (unblock-auto-apply Item 1, the app 5 fix; A10): a worker start-gate refusal (or a
 * driver-side lock refusal) leaves the application 'approved', so without an event the deferral was only
 * a log line. Writes ONE progress event per application per reason per America/Chicago local day:
 * note "deferred: <reason>; stays approved, the next morning run retries", meta { deferred_reason,
 * local_day }. Callers hold the per-application advisory lock (the worker holds it on this same client
 * for its whole run), so the read-then-insert below cannot race another writer for the same row.
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 * @param {string} reason
 * @param {{ now?: Date, actor?: string }} [opts]
 * @returns {Promise<boolean>} true when an event was written, false when today's event already exists
 */
export async function recordDeferral(client, applicationId, reason, opts = {}) {
  const now = opts.now ?? new Date();
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone: DEFERRAL_DAY_TIMEZONE, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now);
  const get = (/** @type {string} */ t) => parts.find((p) => p.type === t)?.value ?? '';
  const localDay = `${get('year')}-${get('month')}-${get('day')}`;
  const reasonText = String(reason ?? 'unknown') || 'unknown';
  const seen = await client.query(
    `SELECT 1 FROM ic_job_application_events WHERE application_id = $1 AND kind = 'progress'
       AND meta->>'deferred_reason' = $2 AND meta->>'local_day' = $3 LIMIT 1`,
    [applicationId, reasonText, localDay],
  );
  if ((seen.rowCount ?? 0) > 0) return false;
  await recordApplicationEvent(client, {
    applicationId, kind: 'progress', actor: opts.actor ?? 'apply',
    note: `deferred: ${reasonText}; stays approved, the next morning run retries`,
    meta: { deferred_reason: reasonText, local_day: localDay },
  });
  return true;
}

/**
 * Whether recordSubmitRequestSent() fired during the application's CURRENT 'submitting' attempt --
 * scoped to events created at or after the most recent state-transition-into-submitting event, so a stale
 * submit_request_sent event left over from an EARLIER attempt (Retry/Resume increments `attempt` and
 * re-enters 'submitting' from scratch) never leaks into this attempt's crash-safety decision. No rows in
 * ic_job_application_events at all for this application -> false (an application that never reached
 * 'submitting' obviously never sent a submit request).
 *
 * Unattended submit spec v2 C2: every production decision (classifyPreSubmit, reconcileStale, the resume
 * gate, the worker's catch block, and the transition guard in transitionUnwrapped) now reads
 * hasSubmitRequestSentEver() instead. No production caller of this per-attempt variant remains; it is
 * kept for callers that explicitly need "did THIS attempt send it" (tests and diagnostics).
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 * @returns {Promise<boolean>}
 */
export async function hasSubmitRequestSentThisAttempt(client, applicationId) {
  const since = await client.query(
    `SELECT created_at FROM ic_job_application_events WHERE application_id = $1 AND kind = 'state' AND to_state = 'submitting' ORDER BY created_at DESC, id DESC LIMIT 1`,
    [applicationId],
  );
  if (since.rowCount === 0) return false;
  const r = await client.query(
    `SELECT 1 FROM ic_job_application_events WHERE application_id = $1 AND kind = 'progress' AND note = 'submit_request_sent' AND created_at >= $2 LIMIT 1`,
    [applicationId, since.rows[0].created_at],
  );
  return r.rowCount > 0;
}

/** ATS types that run through the assisted (model-driven, stop-before-Submit) flow. */
export const ASSISTED_ATS_TYPES = Object.freeze(['linkedin_easy', 'workday', 'company_site']);

/** Progress-event note an assisted run writes after every Next click it made (spec v2 A10). */
export const ASSISTED_NEXT_CLICK_NOTE = 'assisted_next_clicked';

/**
 * Durable marker that an assisted run clicked a Next/Continue button (spec v2 A10): from then on the ATS
 * may hold a saved draft, so a crash or a stale reconcile parks the application for a human instead of
 * leaving it retryable. Written on its own (not inside a transaction), like recordSubmitRequestSent.
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 */
export async function recordAssistedNextClick(client, applicationId) {
  await client.query(
    `INSERT INTO ic_job_application_events (application_id, kind, actor, note) VALUES ($1, 'progress', 'apply', $2)`,
    [applicationId, ASSISTED_NEXT_CLICK_NOTE],
  );
}

/**
 * Whether an assisted run clicked Next during the CURRENT attempt (events at or after the latest
 * transition into 'submitting'). When no such transition event exists at all, ANY recorded Next click
 * counts (the conservative branch: a human looks before anything is retried).
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 * @returns {Promise<boolean>}
 */
export async function hasAssistedNextClickThisAttempt(client, applicationId) {
  const since = await client.query(
    `SELECT created_at FROM ic_job_application_events WHERE application_id = $1 AND kind = 'state' AND to_state = 'submitting' ORDER BY created_at DESC, id DESC LIMIT 1`,
    [applicationId],
  );
  const r = await client.query(
    `SELECT 1 FROM ic_job_application_events WHERE application_id = $1 AND kind = 'progress' AND note = $2 AND ($3::timestamptz IS NULL OR created_at >= $3) LIMIT 1`,
    [applicationId, ASSISTED_NEXT_CLICK_NOTE, since.rowCount ? since.rows[0].created_at : null],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * The durable A10 marker (resume gate spec R3): whether an assisted run EVER clicked Next for this
 * application, across every attempt. Event-derived, so nothing a transition does can clear it: the
 * progress events recordAssistedNextClick() writes are never updated or deleted by any production path,
 * and leaving needs_human (which nulls pending_question and with it requires_human_retry) does not touch
 * them. hasAssistedNextClickThisAttempt() above stays for per-attempt questions; every resume or re-drive
 * decision reads this one.
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 * @returns {Promise<boolean>}
 */
export async function hasAssistedNextClickEver(client, applicationId) {
  const r = await client.query(
    `SELECT 1 FROM ic_job_application_events WHERE application_id = $1 AND kind = 'progress' AND note = $2 LIMIT 1`,
    [applicationId, ASSISTED_NEXT_CLICK_NOTE],
  );
  return (r.rowCount ?? 0) > 0;
}

/**
 * SQL predicate (for a WHERE clause over ic_job_applications aliased `alias`) that is true when the
 * application carries the durable A10 marker. Automatic sweeps use it to skip marked rows up front so
 * they do not log a refusal on every tick; the locked check in resumeAutomatic() is still the authority.
 * @param {string} alias
 */
export function partialDraftSql(alias) {
  return `EXISTS (SELECT 1 FROM ic_job_application_events pde WHERE pde.application_id = ${alias}.id AND pde.kind = 'progress' AND pde.note = '${ASSISTED_NEXT_CLICK_NOTE}')`;
}

/** Shown on the card and returned by every human resume path when the A10 marker is set. */
export const PARTIAL_DRAFT_WARNING = 'An assisted run clicked Next on this application before, so the site (Workday) may hold a partial draft. Check the draft on the site before the run continues.';

/**
 * needs_human -> approved for an AUTOMATIC caller (the credential auto-resume sweeps in
 * src/dashboard/stream.js and bin/apply.js). Same move as resume(), but refuses, under the row lock, when
 * the durable A10 marker is set: only a human may resume an application whose run clicked Next. The
 * refusal is a VALIDATION error with details.reason 'requires_human_retry' so the sweeps' existing
 * per-row catch logs it and moves on.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ actor?: string, note?: string|null, meta?: unknown }} [opts]
 */
export async function resumeAutomatic(client, id, opts = {}) {
  return withTransaction(client, async (c) => {
    const cur = await c.query('SELECT id FROM ic_job_applications WHERE id = $1 FOR UPDATE', [id]);
    if (cur.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
    if (await hasAssistedNextClickEver(c, id)) {
      throw new JobSearchError('VALIDATION', `application ${id} had an assisted Next click; only a human can resume it`, {
        details: { application_id: id, reason: 'requires_human_retry' },
      });
    }
    return transitionUnwrapped(c, id, 'approved', opts, { incrementAttempt: true, expectedFromState: 'needs_human', helperName: 'resumeAutomatic' });
  });
}

/**
 * Whether an application carrying the A10 marker may be driven unattended (unblock-auto-apply F3, A5).
 * Total: `marked` false means there is no marker at all (nothing to decide). With the marker, `allowed` is
 * true ONLY when the latest move into 'approved' was a dashboard approval with partial_draft_acknowledged
 * true, made at or after the latest Next-click marker; any later automated re-approval (it would be the
 * latest approval and is not a dashboard one) or a Next click after the acknowledgement refuses.
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 * @returns {Promise<{ marked: boolean, allowed: boolean }>}
 */
export async function partialDraftDriveStatus(client, applicationId) {
  const r = await client.query(
    `SELECT (SELECT max(created_at) FROM ic_job_application_events WHERE application_id = $1 AND kind = 'progress' AND note = $2) AS marker_at,
            a.created_at AS approved_at, a.actor AS approved_actor, a.meta AS approved_meta
       FROM (SELECT 1) one
       LEFT JOIN LATERAL (SELECT created_at, actor, meta FROM ic_job_application_events
                           WHERE application_id = $1 AND kind = 'state' AND to_state = 'approved'
                           ORDER BY created_at DESC, id DESC LIMIT 1) a ON true`,
    [applicationId, ASSISTED_NEXT_CLICK_NOTE],
  );
  const row = r.rows[0] ?? {};
  if (!row.marker_at) return { marked: false, allowed: true };
  const acked = row.approved_actor === 'dashboard' && row.approved_meta && row.approved_meta.partial_draft_acknowledged === true;
  const ordered = row.approved_at && new Date(row.marker_at).getTime() <= new Date(row.approved_at).getTime();
  return { marked: true, allowed: Boolean(acked && ordered) };
}

/** States rerouteAts may move an application out of the LinkedIn Easy Apply ATS from (unblock Item 2). */
export const REROUTE_FROM_STATES = Object.freeze(['approved', 'needs_human']);

/**
 * Reroute an application to the external ATS its LinkedIn listing really applies through (unblock-auto-apply
 * Item 2, A1, A3). Runs INSIDE the caller's transaction (the reroute module also runs the exclusion gate
 * with the new URL in the same transaction, before calling this). Under the row lock: the state must be
 * approved or needs_human (and `expectedFromState` when given: A1), and neither the durable submit marker
 * nor the A10 marker may be set; then ats_type and apply_url change, the listing's own apply target is
 * written in the same transaction when `listingTarget` is given (A3), and one note event records the move.
 * The state itself never changes here. Every refusal is VALIDATION with details.reason one of
 * state_not_reroutable | state_changed | submit_request_sent | requires_human_retry.
 * @param {import('pg').ClientBase} c already inside a transaction
 * @param {number} id
 * @param {{ atsType: string, applyUrl: string, actor?: string, note?: string|null, expectedFromState?: string|null, fromStates?: readonly string[], listingTarget?: { applyUrl: string, applyAts: string }|null }} o
 */
export async function rerouteAtsUnwrapped(c, id, o) {
  if (!ATS_TYPES.includes(o.atsType)) throw new JobSearchError('VALIDATION', `ats_type must be one of ${ATS_TYPES.join(', ')}`, { details: { reason: 'ats_type_invalid' } });
  const actor = o.actor ?? 'auto';
  if (!EVENT_ACTORS.includes(actor)) throw new JobSearchError('VALIDATION', `application event actor must be one of ${EVENT_ACTORS.join(', ')}`);
  const cur = await c.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1 FOR UPDATE`, [id]);
  if (cur.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
  const row = cur.rows[0];
  // `fromStates` widens the allowed set for one caller only: the worker's own run, which holds the row in
  // 'submitting' while a company_site landing is handed to its ATS (src/apply/reroute.js rerouteLandedAts).
  if (!(o.fromStates ?? REROUTE_FROM_STATES).includes(row.state)) {
    throw new JobSearchError('VALIDATION', `rerouteAts() refuses application ${id} in state "${row.state}"`, { details: { reason: 'state_not_reroutable', from: row.state } });
  }
  if (o.expectedFromState && row.state !== o.expectedFromState) {
    throw new JobSearchError('VALIDATION', `rerouteAts() expected application ${id} in "${o.expectedFromState}", it is "${row.state}"`, { details: { reason: 'state_changed', from: row.state } });
  }
  if (await hasSubmitRequestSentEver(c, id)) {
    throw new JobSearchError('VALIDATION', `application ${id} already had a submit request sent; it is never rerouted`, { details: { reason: 'submit_request_sent' } });
  }
  if (await hasAssistedNextClickEver(c, id)) {
    throw new JobSearchError('VALIDATION', `application ${id} had an assisted Next click; only a human can move it on`, { details: { reason: 'requires_human_retry' } });
  }
  const r = await c.query(
    `UPDATE ic_job_applications SET ats_type = $2, apply_url = $3, updated_at = now() WHERE id = $1 RETURNING ${APPLICATION_COLS}`,
    [id, o.atsType, o.applyUrl],
  );
  if (o.listingTarget) {
    await c.query(
      `UPDATE ic_job_listings SET apply_url = $2, apply_ats = $3, apply_ats_confidence = 'exact', apply_easy_only = false WHERE id = $1`,
      [row.listing_id, o.listingTarget.applyUrl, o.listingTarget.applyAts],
    );
  }
  await insertApplicationEvent(c, {
    applicationId: id, kind: 'note', actor, note: o.note ?? `rerouted from ${row.ats_type} to ${o.atsType}`,
    meta: { from_ats: row.ats_type, to_ats: o.atsType, apply_url: o.applyUrl, from_apply_url: row.apply_url ?? null },
  });
  return r.rows[0];
}

/**
 * rerouteAtsUnwrapped in its own transaction.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {Parameters<typeof rerouteAtsUnwrapped>[2]} o
 */
export async function rerouteAts(client, id, o) {
  return withTransaction(client, (c) => rerouteAtsUnwrapped(c, id, o));
}

/** pending_question.kind of every park the morning approved driver and reroute make (unblock Items 1-2). */
export const MORNING_DRIVER_PARK_KIND = 'morning_driver_park';

/**
 * approved -> needs_human for the morning driver or reroute (A1): one transaction, the row lock, and
 * expectedFromState 'approved', so a row that moved on since it was read is refused (VALIDATION) and left
 * alone. pending_question kind morning_driver_park with the closed `reason` and a human `label`.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ reason: string, label: string, note?: string, extra?: Record<string, unknown> }} o
 */
export async function parkApproved(client, id, o) {
  return withTransaction(client, (c) => transitionUnwrapped(c, id, 'needs_human', {
    actor: 'auto', note: o.note ?? `morning driver parked: ${o.reason}`,
    pending_question: { kind: MORNING_DRIVER_PARK_KIND, reason: o.reason, label: o.label, ...(o.extra ?? {}) },
  }, { expectedFromState: 'approved', helperName: 'parkApproved' }));
}

/**
 * True when an error is the expected-from-state refusal transitionUnwrapped raises (A1: maps to
 * drove_state_changed).
 * @param {unknown} err
 */
export function isStateChangedRefusal(err) {
  const d = err instanceof JobSearchError ? /** @type {any} */ (err).details : null;
  return Boolean(d && (d.reason === 'state_changed' || d.reason === 'state_not_reroutable' || (typeof d.expected === 'string' && typeof d.from === 'string' && d.expected !== d.from)));
}

/** pending_question for a run that clicked Next and then ended without a verified finish (spec v2 A10). */
export function assistedPartialQuestion(/** @type {string|null} */ pageUrl, /** @type {string} */ why) {
  return {
    kind: 'assisted_partial',
    label: `The assisted run clicked Next at least once and then stopped (${why}). The site may hold a saved draft. Check it before retrying, or finish by hand.`,
    page_url: pageUrl,
    requires_human_retry: true,
  };
}

/**
 * Moves every application stuck in 'submitting' for longer than `maxAgeMinutes` on (A13). Amended by
 * apply pipeline slice 5's duplicate-application guard: a stale row whose CURRENT attempt already recorded
 * "submit_request_sent" (hasSubmitRequestSentThisAttempt above) goes to 'needs_human' with a
 * pending_question asking Damian to verify manually, never 'failed' -- retrying a 'failed' application
 * resubmits the form from scratch, which after a submit request has actually left the browser risks a
 * second, duplicate application at the ATS. A stale row that never got that far (worker died, or was
 * still filling the form) goes to 'failed' exactly as before this slice -- the pre-existing test coverage
 * for that path (test/applications.test.js) is unchanged by this addition. bin/apply.js calls this at
 * worker startup (this is that "later slice" the original doc comment referred to).
 * @param {import('pg').ClientBase} client
 * @param {{ maxAgeMinutes?: number }} [opts]
 */
export async function reconcileStale(client, opts = {}) {
  const maxAgeMinutes = opts.maxAgeMinutes ?? 10;
  return withTransaction(client, async (c) => {
    const stale = await c.query(
      // Assisted runs (LinkedIn Easy Apply, Workday) legitimately stay in 'submitting' for up to 15 minutes
      // (scripted entry plus the headless fill session), so an assisted row is only stale after 20 minutes
      // (spec v2 A8: the exemption is per ATS, and covers a crash between prepare and lease).
      // Unattended submit spec v2 C9: a row whose worker still holds the per-application advisory lock
      // (APPLICATION_LOCK_NAMESPACE, held for the whole run), or whose open lease heartbeated in the last 5
      // minutes, is alive, not stale, whatever its updated_at says.
      `SELECT a.id, a.apply_url FROM ic_job_applications a WHERE a.state = 'submitting' AND a.updated_at < now() - ($1 || ' minutes')::interval
         AND NOT (a.ats_type = ANY($2::text[]) AND a.updated_at >= now() - interval '20 minutes')
         AND NOT EXISTS (SELECT 1 FROM pg_locks pl WHERE pl.locktype = 'advisory' AND pl.granted AND pl.objsubid = 2
                           AND pl.classid = $3::int::oid AND pl.objid = a.id::oid)
         AND NOT EXISTS (SELECT 1 FROM ic_easy_apply_leases l WHERE l.application_id = a.id AND l.closed_at IS NULL
                           AND coalesce(l.last_action_at, l.issued_at) > now() - interval '5 minutes')
         FOR UPDATE OF a`,
      [maxAgeMinutes, ASSISTED_ATS_TYPES, APPLICATION_LOCK_NAMESPACE],
    );
    const results = [];
    for (const staleRow of stale.rows) {
      // C2: the durable marker from ANY attempt (an earlier attempt's submit request is just as able to
      // have produced an application at the site as this one's).
      const sent = await hasSubmitRequestSentEver(c, staleRow.id);
      // Resume gate R3: the durable marker (any attempt), not only this attempt's Next clicks.
      if (!sent && await hasAssistedNextClickEver(c, staleRow.id)) {
        results.push(await transitionUnwrapped(c, staleRow.id, 'needs_human', {
          actor: 'apply',
          note: 'stale submitting reconciled after an assisted Next click; a human checks the saved draft before any retry',
          pending_question: assistedPartialQuestion(staleRow.apply_url ?? null, 'stale reconcile'),
        }, {}));
      } else if (sent) {
        // Spec item 4: crash recovery after the marker routes to submit_unconfirmed, never a retryable state.
        results.push(await transitionUnwrapped(c, staleRow.id, 'needs_human', {
          actor: 'apply',
          note: 'stale submitting reconciled after the submit request was sent; submit unconfirmed, never retried',
          pending_question: submitUnconfirmedQuestion(staleRow.apply_url ?? null, 'the run crashed or timed out after the submit marker'),
        }, {}));
      } else {
        results.push(await transitionUnwrapped(c, staleRow.id, 'failed', {
          actor: 'apply', note: 'stale submitting reconciled', error: 'stale submitting reconciled',
        }, {}));
      }
    }
    return results;
  });
}

/**
 * needs_human -> submitted ("I applied by hand" in the dashboard's needs_human card, plan section 7 /
 * src/core/applications.js's own module doc comment on this exact edge). Rejects with VALIDATION if the
 * application is not currently 'needs_human'. Does NOT increment `attempt` (unlike resume()/retry()): this
 * is not a re-entry into the automated flow, it is the human declaring the flow finished outside it.
 * markSubmitted()'s own listing-status side effect (mark the listing 'applied' when it is still in a
 * pre-application status) applies here identically, via the same helper.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ actor?: string, note?: string|null }} [opts]
 */
export async function markAppliedByHand(client, id, opts = {}) {
  return withTransaction(client, async (c) => {
    const cur = await c.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1 FOR UPDATE`, [id]);
    if (cur.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
    if (cur.rows[0].state !== 'needs_human') {
      throw new JobSearchError('VALIDATION', `markAppliedByHand() requires application ${id} to be in state "needs_human", it is "${cur.rows[0].state}"`, {
        details: { from: cur.rows[0].state, expected: 'needs_human' },
      });
    }
    // Unattended submit spec v2 C8: an application whose final Submit was already sent by the worker is
    // not "applied by hand"; it is already submitted (unconfirmed), and only a matching confirmation
    // (the Gmail cross-check) moves it on. Checked under the row lock.
    if (await hasSubmitRequestSentEver(c, id)) {
      throw new JobSearchError('VALIDATION', 'Already submitted (unconfirmed): the worker sent this application\'s final Submit. It moves to confirmed when a matching confirmation email arrives; it is not marked applied by hand.', {
        details: { application_id: id, reason: 'submit_request_sent' },
      });
    }
    return markSubmittedUnwrapped(c, id, { ...opts, note: opts.note ?? 'marked applied by hand' });
  });
}

/**
 * "Confirm submitted": the HUMAN-only escape hatch for an unconfirmed submit (the dashboard button). Damian
 * checked the site or his email and the submit really went through, but no confirmation email matched.
 * One transaction under the row lock. Total:
 *   needs_human, kind in UNCONFIRMED_SUBMIT_KINDS, submit marker present  -> submitted (actor dashboard,
 *                                                                           note 'confirmed by Damian')
 *   already submitted or confirmed, with a submit marker                   -> noop (idempotent)
 *   anything else (no marker, another kind, another state)                 -> VALIDATION, nothing moves
 * It never reserves a cap slot, never writes a marker, and never starts a worker or clicks anything: it
 * only records what already happened. "I applied by hand" (markAppliedByHand) stays refused on marker rows.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @returns {Promise<{ outcome: 'submitted'|'noop', row: any }>}
 */
export async function confirmSubmittedByHuman(client, id) {
  return withTransaction(client, async (c) => {
    const cur = await c.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1 FOR UPDATE`, [id]);
    if (cur.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
    const row = cur.rows[0];
    const marked = await hasSubmitRequestSentEver(c, id);
    if (!marked) {
      throw new JobSearchError('VALIDATION', `application ${id} has no submit marker; use "I applied by hand" instead`, { details: { application_id: id, reason: 'no_submit_marker' } });
    }
    if (row.state === 'submitted' || row.state === 'confirmed') return { outcome: /** @type {const} */ ('noop'), row };
    const kind = row.pending_question && typeof row.pending_question === 'object' ? row.pending_question.kind : null;
    if (row.state !== 'needs_human' || !UNCONFIRMED_SUBMIT_KINDS.includes(kind)) {
      throw new JobSearchError('VALIDATION', `application ${id} is not an unconfirmed submit (state "${row.state}", kind "${kind}")`, { details: { application_id: id, reason: 'not_unconfirmed_submit' } });
    }
    const updated = await markSubmittedUnwrapped(c, id, { actor: 'dashboard', note: 'confirmed by Damian' });
    return { outcome: /** @type {const} */ ('submitted'), row: updated };
  });
}

/**
 * Gmail cross-check of an unconfirmed submit (unattended submit spec item 5, v2 C7): needs_human (kind in
 * UNCONFIRMED_SUBMIT_KINDS, submit marker present) -> submitted -> confirmed, inside the CALLER's already
 * open transaction or savepoint (src/apply/mail-confirm.js's own boundary, like transitionUnwrapped). The
 * submitted step goes through markSubmittedUnwrapped, so the listing status, the event, and the 5-day nudge
 * behave exactly as for any other submission; the caller completes the nudge. Refuses (VALIDATION) any row
 * that is not in that exact shape, so a race with a human action never double-moves it.
 * @param {import('pg').ClientBase} client already inside a transaction
 * @param {number} id
 * @param {{ note?: string|null, meta?: unknown }} [opts]
 */
export async function confirmUnconfirmedSubmitUnwrapped(client, id, opts = {}) {
  const cur = await client.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1 FOR UPDATE`, [id]);
  if (cur.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
  const row = cur.rows[0];
  const kind = row.pending_question && typeof row.pending_question === 'object' ? row.pending_question.kind : null;
  if (row.state !== 'needs_human' || !UNCONFIRMED_SUBMIT_KINDS.includes(kind)) {
    throw new JobSearchError('VALIDATION', `application ${id} is not an unconfirmed submit (state "${row.state}", kind "${kind}")`, { details: { application_id: id, reason: 'not_unconfirmed_submit' } });
  }
  if (!(await hasSubmitRequestSentEver(client, id))) {
    throw new JobSearchError('VALIDATION', `application ${id} has no submit marker`, { details: { application_id: id, reason: 'no_submit_marker' } });
  }
  await markSubmittedUnwrapped(client, id, { actor: 'apply', note: opts.note ?? 'unconfirmed submit matched a confirmation email', meta: opts.meta });
  return transitionUnwrapped(client, id, 'confirmed', { actor: 'apply', note: opts.note ?? 'confirmed via mail classifier (unconfirmed submit)', meta: opts.meta }, {});
}

/**
 * @param {import('pg').ClientBase} client
 * @param {number} id
 */
export async function getApplication(client, id) {
  const r = await client.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1`, [id]);
  if (r.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
  return r.rows[0];
}

/**
 * The application a listing detail page (or the Approve route) cares about: the most recent non-
 * withdrawn application for the listing, or null when none exists. Mirrors onDocumentLinked's own
 * "most recent non-withdrawn" lookup (A6's partial unique index only ever allows one active application
 * per listing at a time, but a withdrawn-then-recreated history can leave more than one row).
 * @param {import('pg').ClientBase} client
 * @param {number} listingId
 * @returns {Promise<any|null>}
 */
export async function getApplicationForListing(client, listingId) {
  const r = await client.query(
    `SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE listing_id = $1 AND state <> 'withdrawn' ORDER BY id DESC LIMIT 1`,
    [listingId],
  );
  return r.rowCount === 0 ? null : r.rows[0];
}

/**
 * sha256 hex digest of a document already linked under outputRoot, resolved through
 * documents.resolveOutputPath's own safe-path rules (never a raw fs.readFileSync on a caller-supplied
 * path). Used only by approve() below.
 * @param {string} outputRoot
 * @param {string} relPath
 * @returns {string}
 */
function hashOutputFile(outputRoot, relPath) {
  const resolved = resolveOutputPath(outputRoot, relPath);
  if (!resolved.ok) throw new JobSearchError('VALIDATION', `cannot hash document: ${resolved.reason}`, { details: { reason: resolved.reason } });
  return crypto.createHash('sha256').update(fs.readFileSync(resolved.absPath)).digest('hex');
}

/**
 * States that count as "already actively progressing" for the sibling-active check below (review-
 * approvals-list PR, A1/A2): once a sibling application anywhere in the listing's dedup tree has reached
 * one of these, a second application for the same real-world job must never also be approved. A strict
 * subset of "non-withdrawn" -- deliberately narrower than the exclusion classifier's own
 * already_applied_listing branch (which fires on ANY non-withdrawn sibling, including one still in
 * drafting/docs_ready/needs_human/failed) so callers get a more specific, friendlier-to-display signal for
 * the case an operator most needs a clear reason for: another application for this same job has already
 * gone out or is going out right now.
 */
export const SIBLING_ACTIVE_STATES = Object.freeze(['approved', 'submitting', 'submitted', 'confirmed']);

/**
 * Shared blocker check for approve() (below) and the Review page's "Applications awaiting approval" list
 * (dashboard route GET /api/applications, review-approvals-list PR spec A1/A2): whether an application's
 * listing is blocked by the apply exclusion classifier's HARD branches or a closed listing status
 * (src/core/statuses.js STATUS_GROUPS.closed) anywhere in the listing's dedup tree, and whether a sibling
 * application anywhere in that same tree (src/apply/exclusions.js's own duplicate_of walk) has already
 * reached one of SIBLING_ACTIVE_STATES. `blocked`/`blockedReason` and `siblingActive` are reported
 * separately rather than collapsed into one boolean: a sibling in SIBLING_ACTIVE_STATES is also always
 * `blocked` (it is a non-withdrawn sibling, so already_applied_listing fires), but the reverse is not true
 * -- `blocked` alone does not tell a caller WHICH specific, more actionable condition applies.
 *
 * The closed-status check is dedup-tree-aware (follow-up fix, matching blocked_company/
 * already_applied_listing/sibling_active, which were already tree-aware from the start): it is not enough
 * to check only `application.listing_id`'s own status column, because the same real-world job can exist
 * as more than one listing row (root + duplicate_of descendants) with independently-set status columns.
 * An operator who marks the ROOT listing dead/lost/passed/etc. must also block Approve on an application
 * sitting on a DUPLICATE row whose own status was never separately updated -- otherwise the closed status
 * signal on one row is silently invisible to an application living on another row of the very same job.
 *
 * `excludeApplicationId` is always set to `application.id` when calling classifyExclusion: the
 * application's OWN row must never count as "already applied" against itself (see classifyExclusion's own
 * doc comment on that field -- this is exactly the "re-checking a listing that already has its own
 * application" case that field exists for).
 * @param {import('pg').ClientBase} client
 * @param {{ id: number, listing_id: number }} application
 * @param {{ config?: import('../apply/exclusions.js').ExclusionConfig, configDir?: string, listing?: any }} [opts]
 *   `listing` lets a caller that already joined the listing row (the GET /api/applications route) skip a
 *   redundant SELECT; when absent this fetches the row itself.
 * @returns {Promise<{ blocked: boolean, blockedReason: string|null, siblingActive: boolean }>}
 */
export async function checkApplicationBlockers(client, application, opts = {}) {
  const config = opts.config ?? loadExclusionConfig(opts.configDir ?? loadConfig().configDir);
  let listing = opts.listing;
  if (!listing) {
    const listingRes = await client.query(
      `SELECT id, company, company_norm, title, title_norm, apply_url, url, url_normalized, description, status
       FROM ic_job_listings WHERE id = $1`,
      [application.listing_id],
    );
    if (listingRes.rowCount === 0) throw new JobSearchError('NOT_FOUND', `listing ${application.listing_id} not found`);
    listing = listingRes.rows[0];
  }
  const exclusionListing = {
    id: Number(application.listing_id), company: listing.company ?? null, companyNorm: listing.company_norm ?? null,
    title: listing.title ?? null, titleNorm: listing.title_norm ?? null, applyUrl: listing.apply_url ?? null,
    sourceUrl: listing.url_normalized ?? listing.url ?? null, description: listing.description ?? null,
  };
  const verdict = await classifyExclusion(exclusionListing, { client, config, excludeApplicationId: application.id });

  const rootId = await walkDuplicateRoot(client, application.listing_id);
  const treeIds = await collectDuplicateTreeIds(client, rootId);

  let blocked = false;
  let blockedReason = null;
  if (HARD_BRANCHES.includes(verdict.branch)) {
    blocked = true;
    blockedReason = verdict.reason;
  } else {
    const closedRes = await client.query(
      `SELECT id, status FROM ic_job_listings WHERE id = ANY($1::int[]) AND status = ANY($2::text[]) ORDER BY id ASC LIMIT 1`,
      [treeIds, STATUS_GROUPS.closed],
    );
    if (closedRes.rowCount > 0) {
      blocked = true;
      blockedReason = `listing ${closedRes.rows[0].id} status is "${closedRes.rows[0].status}" (closed)`;
    }
  }

  const siblingRes = await client.query(
    `SELECT 1 FROM ic_job_applications WHERE listing_id = ANY($1::int[]) AND id <> $2 AND state = ANY($3::text[]) LIMIT 1`,
    [treeIds, application.id, SIBLING_ACTIVE_STATES],
  );
  const siblingActive = siblingRes.rowCount > 0;

  return { blocked, blockedReason, siblingActive };
}

/**
 * docs_ready -> approved ("Approve" in the dashboard, plan section 7 / section 1's "Store the DOCX hash
 * at Approve"). Everything happens inside ONE transaction (the plan's explicit requirement): validate
 * the application is in docs_ready with a linked resume, reject if the listing/sibling blocker checks
 * above find a reason to (review-approvals-list PR spec A2 -- protects the detail-page Approve button as
 * well as the Review page's own Approve, since both call this same function), hash the linked resume DOCX
 * (and cover letter, if linked) via documents.resolveOutputPath's safe path resolution, transition to
 * 'approved', and store resume_hash/coverletter_hash/approved_at on the SAME row UPDATE the transition
 * itself performs (via transitionUnwrapped's extraSet -- never a second, separately-committed UPDATE
 * after the transition).
 *
 * This slice ships the only writer of approved_at in the whole apply pipeline: transitionUnwrapped's own
 * doc comment on submitted_at/confirmed_at notes "approved_at is deliberately NOT touched by this slice
 * -- the column exists so a later slice's Approve action has somewhere to write it." This is that slice.
 *
 * Deliberately calls transitionUnwrapped directly rather than the exported transition() helper:
 * transition() opens its own withTransaction, which would nest a second BEGIN inside this function's
 * own and break the "same transaction" requirement for the hash writes.
 * @param {import('pg').ClientBase} client
 * @param {number} id
 * @param {{ outputRoot: string, actor?: string, note?: string|null, exclusionConfig?: import('../apply/exclusions.js').ExclusionConfig, configDir?: string, refuseIfPartialDraft?: boolean }} opts
 *   `exclusionConfig`/`configDir` are a test seam only (mirrors createApplication's own `floors` param) --
 *   production callers never set them, letting checkApplicationBlockers load config/apply-exclusions.json
 *   fresh from disk as usual.
 */
export async function approve(client, id, opts) {
  const actor = opts.actor ?? 'dashboard';
  return withTransaction(client, async (c) => {
    const cur = await c.query(`SELECT ${APPLICATION_COLS} FROM ic_job_applications WHERE id = $1 FOR UPDATE`, [id]);
    if (cur.rowCount === 0) throw new JobSearchError('NOT_FOUND', `application ${id} not found`);
    const row = cur.rows[0];
    if (row.state !== 'docs_ready') {
      throw new JobSearchError('VALIDATION', `approve() requires application ${id} to be in state "docs_ready", it is "${row.state}"`, {
        details: { from: row.state, expected: 'docs_ready' },
      });
    }
    // Resume gate R3: an automatic re-drive (bin/auto-apply.js) refuses a marked row under this lock.
    if (opts.refuseIfPartialDraft) await partialDraftGateLocked(c, id, 'refuse', false);
    if (!row.resume_doc_id) {
      throw new JobSearchError('VALIDATION', `approve() requires application ${id} to have a linked resume document`);
    }

    const blockers = await checkApplicationBlockers(c, { id: row.id, listing_id: row.listing_id }, {
      config: opts.exclusionConfig, configDir: opts.configDir,
    });
    if (blockers.blocked) {
      throw new JobSearchError('VALIDATION', `approve() blocked: ${blockers.blockedReason}`, {
        details: { application_id: id, reason: blockers.blockedReason },
      });
    }
    if (blockers.siblingActive) {
      const reason = `another application for this listing (or a duplicate of it) is already ${SIBLING_ACTIVE_STATES.join('/')}`;
      throw new JobSearchError('VALIDATION', `approve() blocked: ${reason}`, { details: { application_id: id, reason } });
    }

    const resumeDoc = await c.query('SELECT rel_path FROM ic_job_documents WHERE id = $1', [row.resume_doc_id]);
    if (resumeDoc.rowCount === 0) throw new JobSearchError('NOT_FOUND', `document ${row.resume_doc_id} not found`);
    // Stale or foreign resume guard (S3): never hand a human an Approve on a resume that no longer matches
    // the CURRENT project index. Throws inside the transaction, so nothing is written.
    const resumeResolved = resolveOutputPath(opts.outputRoot, resumeDoc.rows[0].rel_path);
    if (!resumeResolved.ok) throw new JobSearchError('VALIDATION', `cannot gate resume: ${resumeResolved.reason}`, { details: { reason: resumeResolved.reason } });
    const contentVerdict = checkResumeFile(resumeResolved.absPath, path.join(path.dirname(opts.outputRoot), 'data', 'project-index.md'));
    if (!contentVerdict.ok) {
      throw new JobSearchError('STALE_RESUME', `approve() refused: the linked resume ${resumeResolved.relPath} is stale: ${contentVerdict.reason}`, {
        hint: 'regenerate the resume from the current data, then approve',
        details: { application_id: id, rel_path: resumeResolved.relPath, missing: contentVerdict.missing.join('; ').slice(0, 300) },
      });
    }
    const resumeHash = hashOutputFile(opts.outputRoot, resumeDoc.rows[0].rel_path);
    let coverletterHash = null;
    if (row.coverletter_doc_id) {
      const clDoc = await c.query('SELECT rel_path FROM ic_job_documents WHERE id = $1', [row.coverletter_doc_id]);
      if (clDoc.rowCount === 0) throw new JobSearchError('NOT_FOUND', `document ${row.coverletter_doc_id} not found`);
      coverletterHash = hashOutputFile(opts.outputRoot, clDoc.rows[0].rel_path);
    }
    return transitionUnwrapped(c, id, 'approved', { actor, note: opts.note ?? 'approved in dashboard' }, {
      extraSet: { resume_hash: resumeHash, coverletter_hash: coverletterHash, approved_at: new Date() },
    });
  });
}

/**
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 */
export async function listApplicationEvents(client, applicationId) {
  const r = await client.query(
    `SELECT id, application_id, kind, from_state, to_state, actor, note, meta, created_at
     FROM ic_job_application_events WHERE application_id = $1 ORDER BY created_at ASC, id ASC`,
    [applicationId],
  );
  return r.rows;
}
