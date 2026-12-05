// @ts-check
/**
 * Mail confirmation job (apply pipeline slice 7, plan `let-s-brainstorm-a-bit-humble-umbrella.md`
 * section "6. Confirmation tracking", amended by the slice-7 spec-adversary pass -- see the PR body for
 * the full list of amendments). DB- and Gmail-aware orchestration around the pure classifier in
 * mail-classifier.js: watches the owner's Gmail inbox for application-related mail, flips
 * submitted -> confirmed on a matched confirmation, and marks the matched listing `lost` on a matched
 * rejection (see AUTO-RECORDED REJECTIONS below).
 *
 * AUTO-RECORDED REJECTIONS (2026-12-05): OVERRIDES the earlier "never write lost" decision (amended
 * decision 1/2 of slice 7). Owner rule: a scheduled run checks Gmail for rejections, marks matched listings
 * lost, reports, and never asks the owner. matchRejection() is a pure, total classification of one
 * 'rejected' mail against the root listings that are applied/interviewing (or carry a submitted/confirmed
 * application): MARKED, AMBIGUOUS or NO MATCH, failure being the default. Only MARKED writes (status ->
 * lost, a timeline event, a notes line, the nudge completed), guarded by `WHERE status = <expected>` so a
 * listing that changed since it was read is left alone (ledger outcome `race`). Ambiguous, no-match,
 * position-closed and expired mails change no state and are only reported (src/core/report.js). No model
 * judgment is involved anywhere. received -> confirmed stays as before.
 *
 * Auth reuses src/core/google.js exactly the way src/apply/gmail-verify.js and src/adapters/gmail.js
 * already do: classifyAndConnect() with need: {gmailRead: true}, a plain GET against the Gmail REST
 * endpoints, and a total, never-throwing failure classification on any auth problem.
 *
 * UNCONFIRMED SUBMITS (unattended submit spec item 5, v2 C7): a second pool, needs_human rows parked as
 * submit_unconfirmed (or the legacy post_submit_uncertain), is matched ONLY on a strict rule (company plus
 * the full title or a requisition token, and an email dated after the submit marker within 72 hours). One
 * unambiguous match moves needs_human -> submitted -> confirmed in one boundary; any ambiguity leaves every
 * row alone and is logged and recorded.
 *
 * CANDIDATE POOL (amended decision 3): built ONCE per run from `submitted` and `confirmed`
 * applications. A 'received' mail is only ever matched against the `submitted` subset (a 'confirmed'
 * application has nothing left to confirm); a 'rejected'/'closed' mail is matched against BOTH --
 * confirmed UNION submitted -- because a rejection can legitimately arrive after an earlier confirmation
 * mail already flipped the row, and that must still be visible (routed to review), never silently
 * dropped just because the automatic transition already happened.
 *
 * AMBIGUITY (amended decision 3): a company_norm match against more than one candidate application is
 * NEVER resolved by guessing (not by title similarity, not by "most recent", nothing). For rejected/closed
 * mail an ambiguous result changes no state and is reported (ledger outcome `ambiguous`). This is also how the plan's
 * "forwarded thank-you for a different role at the same company" classifier trap is handled: two
 * `submitted` applications for the same company_norm make a 'received' mail ambiguous -- no automatic
 * confirmation of either -- rather than confirming whichever happens to be found first.
 *
 * IDEMPOTENCY (amended decision 6): ic_gmail_processed_messages is checked before a message is acted on
 * and written only once its outcome is fully applied, so a message already handled in an earlier run is
 * never re-classified or re-applied. See sql/013_confirm_mail.sql's own doc comment for the crash-safety
 * argument. BOTH paths (received -> confirmed and rejected -> lost) now commit their effects
 * PLUS the ic_gmail_processed_messages ledger write for that message as ONE DB boundary
 * (withTransaction/withSavepoint, chosen by `dryRun` -- see DRY-RUN CORRECTNESS below), so a genuine
 * crash mid-message leaves NEITHER committed, not a partial state anything has to clean up after the
 * fact:
 *   - received -> confirmed: transitionUnwrapped() (src/core/applications.js, exported for exactly this
 *     -- a caller that is ALREADY inside its own transaction/savepoint boundary, mirroring how that file
 *     already calls it internally from approve()/onDocumentLinked()/markAppliedByHand() for the same
 *     reason) + completeNudge() + recordProcessed() all commit together. The state transition itself is
 *     ALSO a dedup guard independent of the transaction wrap: once confirmed, the application drops out
 *     of the `submitted` candidate pool the NEXT run's loadCandidates()/matchCandidates() build, so even
 *     a message that was somehow replayed outside this boundary would find zero matches and be a
 *     harmless no-op (`no_match`, never a second confirmation).
 *   - rejected -> lost: the write is `UPDATE ... WHERE id = $1 AND status = <expected>` in the same boundary
 *     as the ledger row. A replay finds the listing already lost (it drops out of loadRejectionContext), and
 *     a listing that moved on since it was read records outcome `race` and is left alone.
 *
 * DRY-RUN CORRECTNESS (`dryRun` option below, bin/confirm.js's `--dry-run`): the DB boundary above is
 * DRY-RUN-AWARE, not always the same primitive. bin/confirm.js --dry-run wraps its ENTIRE call to
 * runMailConfirm() in one outer `BEGIN ... ROLLBACK` on the same client, specifically so a rehearsal run
 * never persists anything. A plain `withTransaction()` (BEGIN/COMMIT) issued PER MESSAGE inside that
 * outer transaction is a real bug, not a no-op: Postgres treats a nested `BEGIN` as a no-op WARNING, but
 * the matching `COMMIT` is NOT a no-op -- it commits the OUTER transaction early, so the caller's final
 * `ROLLBACK` has nothing left to undo (found in review on the rejected/closed path; the approver
 * reproduced it empirically -- status flip, review-queue row, event, and ledger row all persisted despite
 * `--dry-run` plus `ROLLBACK`). The SAME hazard exists for the received -> confirmed path's own boundary
 * for the identical reason, found and fixed in the same pass (not flagged in the original review, which
 * was scoped to the rejected/closed path only -- see the PR body's "known gap found before merge" note).
 * The fix, applied uniformly to both boundaries: `runMailConfirm({ ..., dryRun: true })` (bin/confirm.js
 * passes its own `args.dryRun` straight through) makes handleMessage() use `withSavepoint()` instead of
 * `withTransaction()` -- a SAVEPOINT nests correctly inside an already-open transaction and its
 * RELEASE SAVEPOINT never commits anything the caller did not ask to commit, so the caller's outer
 * ROLLBACK still undoes everything. `dryRun: true` is ONLY safe to pass when the caller has ALREADY
 * opened that outer transaction itself and WILL roll it back after this call returns -- passing it
 * without that outer transaction would make `SAVEPOINT` fail outright (Postgres refuses a SAVEPOINT
 * outside a transaction block), which is a loud, immediate error rather than the silent
 * commits-when-it-shouldn't failure mode this fixes.
 */
import { classifyAndConnect } from '../core/google.js';
import {
  transitionUnwrapped, getApplication, APPLY_NUDGE_PREFIX, UNCONFIRMED_SUBMIT_KINDS, SUBMIT_REQUEST_SENT_NOTE, confirmUnconfirmedSubmitUnwrapped,
} from '../core/applications.js';
import { completeFollowup } from '../core/followups.js';
import { recordEvent } from '../core/events.js';
import { withTransaction, withSavepoint } from '../core/db.js';
import { JobSearchError } from '../core/errors.js';
import { classifyApplicationMail, mailUrlContradictsCandidate, isRegretOnlyRejection } from './mail-classifier.js';
import { STATUS_GROUPS } from '../core/statuses.js';

export const GMAIL_MESSAGES_URL = 'https://gmail.googleapis.com/gmail/v1/users/me/messages';
/** How far back the Gmail search looks. Decoupled from the 5-day nudge window on purpose: a mail that
 * arrives on day 6 (after the nudge already fired) must still be found and processed. */
export const MAILBOX_WINDOW_DAYS = 21;
const LIST_PAGE_SIZE = 50;
const MAX_PAGES = 3;

/**
 * base64url (Gmail body.data) -> utf8 text. Duplicated from src/adapters/gmail.js / src/apply/gmail-verify.js
 * deliberately (both of those already duplicate this same ~3-line decode rather than share it across the
 * scan/apply boundary -- see gmail-verify.js's own doc comment for the rationale this module follows too).
 * @param {string} s
 */
function base64urlDecode(s) {
  return Buffer.from(String(s).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
}

/**
 * @param {any} payload
 * @param {string} name
 * @returns {string|null}
 */
function headerValue(payload, name) {
  const headers = payload && Array.isArray(payload.headers) ? payload.headers : [];
  const h = headers.find((/** @type {any} */ x) => String(x.name ?? '').toLowerCase() === name.toLowerCase());
  return h ? String(h.value) : null;
}

/** The display-name portion of a From header ("Acme Careers <hr@acme.com>" -> "Acme Careers"), or null. */
function fromDisplayName(fromHeader) {
  if (!fromHeader) return null;
  const m = /^([^<]+)<[^>]+>$/.exec(fromHeader.trim());
  const name = m ? m[1].trim().replace(/^"|"$/g, '') : null;
  return name && name.length ? name : null;
}

/**
 * Recursively walk a Gmail message payload to any depth, collecting the first text/plain and first
 * text/html leaf found. Duplicated from src/adapters/gmail.js / gmail-verify.js (same rationale).
 * @param {any} part
 * @param {{ text: string|null, html: string|null }} out
 */
function collectBodyParts(part, out) {
  if (!part) return;
  if (part.mimeType === 'text/plain' && !out.text && part.body && typeof part.body.data === 'string') {
    out.text = base64urlDecode(part.body.data);
  }
  if (part.mimeType === 'text/html' && !out.html && part.body && typeof part.body.data === 'string') {
    out.html = base64urlDecode(part.body.data);
  }
  if (Array.isArray(part.parts)) {
    for (const p of part.parts) collectBodyParts(p, out);
  }
}

/**
 * Candidate applications for correlation: every `submitted` or `confirmed` application, joined to its
 * listing's company_norm/company/title/status and the application's own apply_url (for the URL-veto
 * check in mail-classifier.js's mailUrlContradictsCandidate).
 * @param {import('pg').ClientBase} client
 * @returns {Promise<Array<{ application_id: number, listing_id: number, state: string, apply_url: string|null, company: string|null, company_norm: string|null, title: string|null, listing_status: string|null }>>}
 */
async function loadCandidates(client) {
  const r = await client.query(
    `SELECT a.id AS application_id, a.listing_id, a.state, a.apply_url,
            l.company, l.company_norm, l.title, l.status AS listing_status
     FROM ic_job_applications a
     JOIN ic_job_listings l ON l.id = a.listing_id
     WHERE a.state = ANY($1::text[]) AND l.status IS DISTINCT FROM 'lost'`,
    [['submitted', 'confirmed']],
  );
  return r.rows.map((row) => ({
    application_id: Number(row.application_id),
    listing_id: Number(row.listing_id),
    state: row.state,
    apply_url: row.apply_url,
    company: row.company,
    company_norm: row.company_norm,
    title: row.title,
    listing_status: row.listing_status,
  }));
}

/** How long after the submit marker a confirmation email may arrive and still match (spec v2 C7). */
export const UNCONFIRMED_MATCH_WINDOW_MS = 72 * 60 * 60 * 1000;

/**
 * Unconfirmed submits (unattended submit spec item 5, v2 C7): needs_human applications parked as
 * submit_unconfirmed (or the legacy post_submit_uncertain), each with the time of its LATEST submit marker.
 * A row with no marker at all is left out: without a marker time no email can be dated after it.
 * @param {import('pg').ClientBase} client
 * @returns {Promise<Array<{ application_id: number, listing_id: number, apply_url: string|null, company: string|null, company_norm: string|null, title: string|null, marker_at: Date }>>}
 */
export async function loadUnconfirmedCandidates(client) {
  const r = await client.query(
    `SELECT a.id AS application_id, a.listing_id, a.apply_url, l.company, l.company_norm, l.title,
            (SELECT max(t) FROM (
               SELECT created_at AS t FROM ic_job_submit_markers WHERE application_id = a.id
               UNION ALL
               SELECT created_at FROM ic_job_application_events WHERE application_id = a.id AND kind = 'progress' AND note = $2
             ) x) AS marker_at
       FROM ic_job_applications a
       JOIN ic_job_listings l ON l.id = a.listing_id
      WHERE a.state = 'needs_human' AND a.pending_question->>'kind' = ANY($1::text[])`,
    [UNCONFIRMED_SUBMIT_KINDS, SUBMIT_REQUEST_SENT_NOTE],
  );
  return r.rows.filter((row) => row.marker_at).map((row) => ({
    application_id: Number(row.application_id), listing_id: Number(row.listing_id), apply_url: row.apply_url,
    company: row.company, company_norm: row.company_norm, title: row.title, marker_at: new Date(row.marker_at),
  }));
}

/** Lowercase, every non-alphanumeric run to one space, padded so whole-phrase checks need no regex. @param {unknown} s */
function phraseNorm(s) {
  return ` ${String(s ?? '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim()} `;
}

/**
 * Requisition-like tokens in an apply URL's path and query values: a token carrying at least 5 digits
 * (e.g. 12345, R0012345, JR-104455), never a bare short number such as a year.
 * @param {string|null} applyUrl
 * @returns {string[]}
 */
export function requisitionTokens(applyUrl) {
  if (typeof applyUrl !== 'string') return [];
  /** @type {URL} */
  let u;
  try {
    u = new URL(applyUrl);
  } catch {
    return [];
  }
  const raw = [...u.pathname.split('/'), ...[...u.searchParams.values()]];
  const out = new Set();
  for (const part of raw) {
    for (const tok of String(part).split(/[^A-Za-z0-9-]+/)) {
      const t = tok.replace(/^-+|-+$/g, '');
      if ((t.match(/\d/g) ?? []).length >= 5 && t.length <= 24) out.add(t.toLowerCase());
    }
  }
  return [...out];
}

/**
 * Strict match of a 'received' mail against the unconfirmed-submit pool (spec v2 C7): the company_norm
 * matches, the URL veto does not fire, the email is dated AFTER the submit marker and within 72 hours of
 * it, and the mail names the role: the listing's full title as a whole phrase, or a requisition token from
 * the apply URL as a whole word. Returns every match (0, 1, or many); the caller never guesses.
 * @param {Awaited<ReturnType<typeof loadUnconfirmedCandidates>>} pool
 * @param {string|null} companyNorm
 * @param {string} mailText
 * @param {Date|null} receivedAt
 */
export function matchUnconfirmed(pool, companyNorm, mailText, receivedAt) {
  if (!companyNorm || !(receivedAt instanceof Date) || Number.isNaN(receivedAt.getTime())) return [];
  const mailPhrase = phraseNorm(mailText);
  return pool.filter((c) => {
    if (c.company_norm !== companyNorm || mailUrlContradictsCandidate(mailText, c.apply_url)) return false;
    const delta = receivedAt.getTime() - c.marker_at.getTime();
    if (!(delta > 0 && delta <= UNCONFIRMED_MATCH_WINDOW_MS)) return false;
    const title = phraseNorm(c.title);
    const titleHit = title.trim().length > 0 && mailPhrase.includes(title);
    const reqHit = requisitionTokens(c.apply_url).some((t) => mailPhrase.includes(phraseNorm(t)));
    return titleHit || reqHit;
  });
}

/**
 * Company_norm match within `pool`, with the URL-veto check applied (classifier traps). Never guesses:
 * returns the matches array as-is (0, 1, or many) for the caller to branch on.
 * @param {Array<ReturnType<typeof loadCandidates> extends Promise<infer T> ? T[number] : never>} pool
 * @param {string} companyNorm
 * @param {string} mailText
 */
function matchCandidates(pool, companyNorm, mailText) {
  if (!companyNorm) return [];
  return pool.filter((c) => c.company_norm === companyNorm && !mailUrlContradictsCandidate(mailText, c.apply_url));
}

/**
 * @param {import('pg').ClientBase} client
 * @param {string} messageId
 */
async function alreadyProcessed(client, messageId) {
  const r = await client.query('SELECT 1 FROM ic_gmail_processed_messages WHERE message_id = $1', [messageId]);
  return r.rowCount > 0;
}

/**
 * @param {import('pg').ClientBase} client
 * @param {{ messageId: string, kind: string, companyRaw: string|null, companyNorm: string|null, applicationId: number|null, outcome: string, note?: string|null, listingId?: number|null, subject?: string|null, fromDisplay?: string|null }} o
 */
async function recordProcessedRow(client, o) {
  await client.query(
    `INSERT INTO ic_gmail_processed_messages (message_id, kind, company_raw, company_norm, application_id, outcome, note, listing_id, subject, from_display)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
     ON CONFLICT (message_id) DO NOTHING`,
    [o.messageId, o.kind, o.companyRaw, o.companyNorm || null, o.applicationId, o.outcome, o.note ?? null, o.listingId ?? null,
      o.subject ? String(o.subject).slice(0, 300) : null, o.fromDisplay ? String(o.fromDisplay).slice(0, 200) : null],
  );
}

// ---------------------------------------------------------------------------
// AUTO-RECORDED REJECTIONS: candidate loading and the pure matcher.
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} RejectionListing
 * @property {number} id ROOT listing id (duplicates collapse to the duplicate_of root)
 * @property {string|null} company_norm
 * @property {string|null} title
 * @property {string|null} status
 * @property {string|null} applyUrl apply_url of the listing's latest application, for the URL veto
 * @property {Date|null} appliedAt first change to `applied` across the root and its duplicates; null = never
 */

/**
 * @typedef {Object} RejectionContext
 * @property {RejectionListing[]} listings candidate root listings
 * @property {Map<string, Array<{ id: number, title: string|null, status: string }>>} byCompany every root listing per candidate company_norm (any status)
 * @property {string[]} universe every distinct company_norm in the table, for longest-phrase resolution
 */

const CLOSED_STATUSES = new Set(STATUS_GROUPS.closed);
/** ATS and job-board names: never a company match from From or body text (subject only). */
const ATS_NAMES = new Set(['linkedin', 'indeed', 'workday', 'greenhouse', 'lever', 'icims', 'smartrecruiters', 'smart recruiters', 'taleo', 'jobvite', 'ashby', 'ziprecruiter', 'zip recruiter', 'glassdoor']);
const INTERVIEW_RE = /\b(?:interview\w*|reschedul\w*|schedul\w*|calendar|availability|invit\w*)\b/i;

/** Accents stripped, then the file's one phraseNorm. @param {unknown} s */
function normText(s) {
  return phraseNorm(String(s ?? '').normalize('NFD').replace(/[̀-ͯ]/g, ''));
}

/** Plain text of an html body: style, script, tags and URLs removed. @param {string} html */
export function htmlToPlain(html) {
  return String(html ?? '')
    .replace(/<(style|script)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/https?:\/\/[^\s"'<>]+/gi, ' ');
}

/**
 * @param {{ subject: string, text: string, html: string, fromName: string|null, receivedAt?: Date|null }} msg
 * @param {{ company_norm: string, kind: string }} classified
 * @param {string} mailText raw subject+text+html, for the URL veto only
 */
export function buildRejectionMail(msg, classified, mailText) {
  const body = msg.text ? msg.text : htmlToPlain(msg.html);
  return {
    subject: msg.subject, body, mailText, fromName: msg.fromName, companyNorm: classified.company_norm || '',
    receivedAt: msg.receivedAt ?? null, regretOnly: isRegretOnlyRejection(`${msg.subject}\n${body}`),
    subjectP: normText(msg.subject), bodyP: normText(body), fromP: normText(msg.fromName ?? ''), allP: normText(`${msg.subject}\n${body}`),
  };
}

/**
 * Company key (A1). Equality: phraseNorm of the stored company_norm (lowercase, accents stripped, every
 * non-alphanumeric run one space), at least 3 characters, as a whole phrase. Multi-token names match the
 * subject, plain body or From display name; single-token names only the subject, From display name or the
 * extracted company_raw; an ATS or job-board name only the subject.
 * @param {string|null} companyNorm
 * @param {ReturnType<typeof buildRejectionMail>} mail
 */
function companyHit(companyNorm, mail) {
  const p = normText(companyNorm);
  const t = p.trim();
  if (t.length < 3) return false;
  if (ATS_NAMES.has(t)) return mail.subjectP.includes(p);
  if (mail.subjectP.includes(p) || mail.fromP.includes(p)) return true;
  if (!t.includes(' ')) return Boolean(mail.companyNorm) && normText(mail.companyNorm) === p;
  return mail.bodyP.includes(p);
}

/** Title key (A4): at least 3 tokens after phraseNorm, whole phrase in subject or body. @param {string|null} title @param {string} allP */
function titleHit(title, allP) {
  const p = normText(title);
  const t = p.trim();
  if (!t || t.split(' ').length < 3) return false;
  return allP.includes(p);
}

/**
 * Pure, total classification of one 'rejected' (or 'closed') mail against the candidate listings. Failure is the
 * default: anything not provably one listing is AMBIGUOUS or NO MATCH, never a guess.
 * @param {RejectionContext} ctx
 * @param {ReturnType<typeof buildRejectionMail>} mail
 * @returns {{ outcome: 'marked'|'ambiguous'|'no_match', listing: RejectionListing|null, hits: RejectionListing[], reason: string }}
 */
export function matchRejection(ctx, mail) {
  const received = mail.receivedAt instanceof Date && !Number.isNaN(mail.receivedAt.getTime()) ? mail.receivedAt : null;
  let hits = ctx.listings.filter((l) => l.appliedAt && received && received > l.appliedAt
    && !mailUrlContradictsCandidate(mail.mailText, l.applyUrl) && companyHit(l.company_norm, mail));
  // A longer company name that also matches ("Acme Health") beats the shorter one ("Acme").
  hits = hits.filter((l) => {
    const p = normText(l.company_norm);
    return !ctx.universe.some((q) => { const qp = normText(q); return qp !== p && qp.includes(p) && companyHit(q, mail); });
  });
  if (hits.length === 0) return { outcome: 'no_match', listing: null, hits, reason: 'no company match' };
  if (INTERVIEW_RE.test(`${mail.subject}\n${mail.body}`)) return { outcome: 'ambiguous', listing: null, hits, reason: 'interview wording' };
  const strong = hits.filter((l) => titleHit(l.title, mail.allP));
  /** @type {RejectionListing} */
  let target;
  let reason;
  if (strong.length > 1) return { outcome: 'ambiguous', listing: null, hits, reason: 'more than one strong match' };
  if (strong.length === 1) {
    target = strong[0];
    reason = 'company and title';
  } else {
    if (hits.length !== 1) return { outcome: 'ambiguous', listing: null, hits, reason: 'company matches more than one listing' };
    target = hits[0];
    const all = ctx.byCompany.get(String(target.company_norm)) ?? [];
    const open = all.filter((o) => !CLOSED_STATUSES.has(o.status));
    if (open.length !== 1 || open[0].id !== target.id) return { outcome: 'ambiguous', listing: null, hits, reason: 'company has other open listings' };
    if (target.status !== 'applied') return { outcome: 'ambiguous', listing: null, hits, reason: 'weak match on a listing that is not applied' };
    if (all.some((o) => o.id !== target.id && titleHit(o.title, mail.allP))) return { outcome: 'ambiguous', listing: null, hits, reason: 'mail names another listing' };
    reason = 'company only, single open applied listing';
  }
  if (target.status === 'interviewing' && mail.regretOnly) return { outcome: 'ambiguous', listing: null, hits, reason: 'regret wording alone on an interviewing listing' };
  return { outcome: 'marked', listing: target, hits, reason };
}

/**
 * Candidate root listings for rejection matching: status applied or interviewing, or any listing with a
 * submitted/confirmed application; never lost; duplicates collapse to their root (recursive, cycle-guarded) and
 * eligibility is judged on the root's own status.
 * @param {import('pg').ClientBase} client
 * @returns {Promise<RejectionContext>}
 */
export async function loadRejectionContext(client) {
  const dup = await client.query('SELECT id, duplicate_of FROM ic_job_listings WHERE duplicate_of IS NOT NULL');
  const parent = new Map(dup.rows.map((r) => [Number(r.id), Number(r.duplicate_of)]));
  /** @param {number} id @returns {number|null} */
  const rootOf = (id) => {
    const seen = new Set();
    let cur = id;
    while (parent.has(cur)) {
      if (seen.has(cur)) return null;
      seen.add(cur);
      cur = /** @type {number} */ (parent.get(cur));
    }
    return cur;
  };
  /** @type {Map<number, number[]>} */
  const members = new Map();
  for (const id of parent.keys()) {
    const root = rootOf(id);
    if (root !== null) members.set(root, [...(members.get(root) ?? []), id]);
  }
  const r = await client.query(
    `SELECT l.id, l.company_norm, l.title, l.status,
            (SELECT a.apply_url FROM ic_job_applications a WHERE a.listing_id = l.id ORDER BY a.id DESC LIMIT 1) AS apply_url
       FROM ic_job_listings l
      WHERE l.duplicate_of IS NULL AND coalesce(l.record_kind, 'listing') = 'listing'
        AND l.status IS DISTINCT FROM 'lost'
        AND (l.status IN ('applied', 'interviewing')
             OR EXISTS (SELECT 1 FROM ic_job_applications a WHERE a.listing_id = l.id AND a.state IN ('submitted', 'confirmed')))`,
  );
  const roots = r.rows.map((row) => Number(row.id));
  const allIds = [...new Set(roots.flatMap((id) => [id, ...(members.get(id) ?? [])]))];
  /** @type {Map<number, Date>} */
  const applied = new Map();
  if (allIds.length) {
    const ev = await client.query(
      `SELECT listing_id, min(at) AS first_at FROM ic_job_events WHERE kind = 'status' AND to_status = 'applied' AND listing_id = ANY($1::int[]) GROUP BY listing_id`,
      [allIds],
    );
    for (const row of ev.rows) applied.set(Number(row.listing_id), new Date(row.first_at));
  }
  const listings = r.rows.map((row) => {
    const times = [Number(row.id), ...(members.get(Number(row.id)) ?? [])].map((id) => applied.get(id)).filter((d) => d instanceof Date);
    const appliedAt = times.length ? new Date(Math.min(...times.map((d) => /** @type {Date} */ (d).getTime()))) : null;
    return { id: Number(row.id), company_norm: row.company_norm, title: row.title, status: row.status, applyUrl: row.apply_url ?? null, appliedAt };
  });
  const norms = [...new Set(listings.map((l) => l.company_norm).filter((n) => typeof n === 'string' && n))];
  /** @type {RejectionContext['byCompany']} */
  const byCompany = new Map();
  if (norms.length) {
    const cl = await client.query(
      `SELECT id, company_norm, title, coalesce(status, 'new') AS status FROM ic_job_listings
        WHERE company_norm = ANY($1::text[]) AND duplicate_of IS NULL AND coalesce(record_kind, 'listing') = 'listing'`,
      [norms],
    );
    for (const row of cl.rows) {
      const list = byCompany.get(row.company_norm) ?? [];
      list.push({ id: Number(row.id), title: row.title, status: row.status });
      byCompany.set(row.company_norm, list);
    }
  }
  const uni = await client.query(`SELECT DISTINCT company_norm FROM ic_job_listings WHERE company_norm IS NOT NULL AND company_norm <> ''`);
  return { listings, byCompany, universe: uni.rows.map((row) => row.company_norm) };
}

/**
 * Complete the unconditional 5-day nudge follow-up correlated to `applicationId` (created_from =
 * `apply-nudge:<id>`), if one is still open/snoozed. Best-effort: a completion failure is logged and
 * swallowed, never allowed to undo the confirmation transition that already committed (mirrors
 * createFollowup's own "calendar failure is a warning, not a throw" posture for the SAME reason -- the
 * follow-up bookkeeping must never be able to roll back the fact that the application confirmed).
 * @param {import('pg').ClientBase} client
 * @param {number} applicationId
 * @param {(fields: Record<string, unknown>) => void} logError
 */
async function completeNudge(client, applicationId, logError) {
  try {
    const r = await client.query(
      `SELECT id FROM ic_followups WHERE created_from = $1 AND status IN ('open', 'snoozed') ORDER BY id ASC LIMIT 1`,
      [`${APPLY_NUDGE_PREFIX}${applicationId}`],
    );
    if (r.rowCount === 0) return;
    await completeFollowup(client, Number(r.rows[0].id));
  } catch (err) {
    logError({ evt: 'confirm_nudge_complete_failed', application_id: applicationId, ...errFieldsLite(err) });
  }
}

/** Local, dependency-free version of core/errors.js's errFields (avoids importing it just for this one log line). */
function errFieldsLite(err) {
  const message = err && typeof err === 'object' && 'message' in err ? String(/** @type {any} */ (err).message) : String(err);
  return { err_message: message.slice(0, 300) };
}

/**
 * Handle one already-fetched, already-decoded message. Returns the outcome string recorded to
 * ic_gmail_processed_messages, or throws (the caller decides whether to record `unknown`/skip on error --
 * see runMailConfirm's per-message try/catch).
 * @param {import('pg').ClientBase} client
 * @param {{ messageId: string, subject: string, text: string, html: string, fromName: string|null, receivedAt?: Date|null }} msg
 * @param {Awaited<ReturnType<typeof loadCandidates>>} candidates
 * @param {(fields: Record<string, unknown>) => void} log
 * @param {(fields: Record<string, unknown>) => void} logError
 * @param {boolean} dryRun see the module doc comment's DRY-RUN CORRECTNESS section: true ONLY when
 *   `client` is already inside an outer transaction the caller (bin/confirm.js --dry-run) will itself
 *   roll back -- selects withSavepoint() over withTransaction() for both DB boundaries below so this
 *   function's own commit-equivalent can never touch that outer transaction early.
 * @param {Awaited<ReturnType<typeof loadUnconfirmedCandidates>>} [unconfirmed] the unconfirmed-submit pool
 * @param {RejectionContext} [rej] the rejection-matching context (loadRejectionContext)
 */
async function handleMessage(client, msg, candidates, log, logError, dryRun, unconfirmed = [], rej = { listings: [], byCompany: new Map(), universe: [] }) {
  const wrap = dryRun ? withSavepoint : withTransaction;
  // Every ledger row records the subject and From display name the report later shows.
  const recordProcessed = (/** @type {import('pg').ClientBase} */ c, /** @type {any} */ o) => recordProcessedRow(c, { subject: msg.subject, fromDisplay: msg.fromName, ...o });
  const classified = classifyApplicationMail({ subject: msg.subject, text: msg.text, html: msg.html, fromName: msg.fromName });
  const mailText = `${msg.subject}\n${msg.text}\n${msg.html}`;
  log({ evt: 'confirm_message_classified', message_id: msg.messageId, kind: classified.kind, company_raw: classified.company_raw, company_norm: classified.company_norm });

  if (classified.kind === 'unknown') {
    // Reported only when the subject or From display name names a candidate company (A8 cuts).
    const probe = buildRejectionMail(msg, classified, mailText);
    const named = rej.listings.some((l) => companyHit(l.company_norm, { ...probe, bodyP: ' ', companyNorm: '' }));
    const outcome = named ? 'unknown_named' : 'unknown';
    await recordProcessed(client, { messageId: msg.messageId, kind: 'unknown', companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId: null, outcome });
    return outcome;
  }

  if (classified.kind === 'received') {
    const pool = candidates.filter((c) => c.state === 'submitted');
    const matches = matchCandidates(pool, classified.company_norm, mailText);
    // Unattended submit spec item 5, v2 C7: an unconfirmed submit is matched only on the strict rule
    // (company + title or requisition token + dated after the marker within 72h). Any ambiguity, against
    // other unconfirmed rows OR an ordinary submitted row of the same company, leaves every row as it is
    // and is surfaced (log + ledger note); never a guessed confirmation.
    const uMatches = matchUnconfirmed(unconfirmed, classified.company_norm, mailText, msg.receivedAt ?? null);
    if (uMatches.length > 0) {
      if (uMatches.length + matches.length > 1) {
        const ids = [...uMatches.map((m) => m.application_id), ...matches.map((m) => m.application_id)];
        log({ evt: 'confirm_unconfirmed_ambiguous', message_id: msg.messageId, application_ids: ids.join(',') });
        await recordProcessed(client, {
          messageId: msg.messageId, kind: 'received', companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId: null,
          outcome: 'ambiguous_unconfirmed', note: `${ids.length} candidates (unconfirmed submits and submitted): application ids ${ids.join(',')}`,
        });
        return 'ambiguous_unconfirmed';
      }
      const target = uMatches[0];
      return wrap(client, async (c) => {
        await confirmUnconfirmedSubmitUnwrapped(c, target.application_id, {
          note: 'unconfirmed submit matched a confirmation email (company, role, and time window)',
          meta: { message_id: msg.messageId, company_norm: classified.company_norm, matched_phrase: classified.matchedPhrase, received_at: msg.receivedAt ? msg.receivedAt.toISOString() : null },
        });
        await completeNudge(c, target.application_id, logError);
        await recordProcessed(c, { messageId: msg.messageId, kind: 'received', companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId: target.application_id, outcome: 'confirmed_unconfirmed' });
        return 'confirmed_unconfirmed';
      });
    }
    if (matches.length === 0) {
      await recordProcessed(client, { messageId: msg.messageId, kind: 'received', companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId: null, outcome: 'no_match' });
      return 'no_match';
    }
    if (matches.length > 1) {
      await recordProcessed(client, {
        messageId: msg.messageId, kind: 'received', companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId: null,
        outcome: 'ambiguous_received', note: `${matches.length} candidates: application ids ${matches.map((m) => m.application_id).join(',')}`,
      });
      return 'ambiguous_received';
    }
    const applicationId = matches[0].application_id;
    const fresh = await getApplication(client, applicationId);
    if (fresh.state === 'confirmed') {
      await completeNudge(client, applicationId, logError);
      await recordProcessed(client, { messageId: msg.messageId, kind: 'received', companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId, outcome: 'already_confirmed' });
      return 'already_confirmed';
    }
    if (fresh.state !== 'submitted') {
      // Race: the row moved on (e.g. withdrawn) between loadCandidates() and now. Never a guessed action.
      await recordProcessed(client, { messageId: msg.messageId, kind: 'received', companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId, outcome: `skipped_state_${fresh.state}` });
      return `skipped_state_${fresh.state}`;
    }
    // Post-review fix: transitionUnwrapped() (not transition(), which self-wraps in withTransaction) so
    // this whole branch -- the state transition, the nudge completion, and the ledger write -- commits as
    // ONE boundary, dry-run-aware exactly like the rejected/closed branch below. This also closes what
    // was previously a documented residual gap (a crash between transition()'s own commit and
    // completeNudge()'s commit used to leave the nudge open forever even though the application had
    // confirmed) -- see the module doc comment.
    return wrap(client, async (c) => {
      await transitionUnwrapped(c, applicationId, 'confirmed', {
        actor: 'apply', note: 'confirmed via mail classifier',
        meta: { message_id: msg.messageId, company_raw: classified.company_raw, company_norm: classified.company_norm, matched_phrase: classified.matchedPhrase },
      }, {});
      await completeNudge(c, applicationId, logError);
      await recordProcessed(c, { messageId: msg.messageId, kind: 'received', companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId, outcome: 'confirmed' });
      return 'confirmed';
    });
  }

  // rejected / closed: matched against root listings (see matchRejection). Closed mails are report-only.
  const mail = buildRejectionMail(msg, classified, mailText);
  const verdict = matchRejection(rej, mail);
  const base = { messageId: msg.messageId, kind: classified.kind, companyRaw: classified.company_raw, companyNorm: classified.company_norm, applicationId: null };
  if (classified.kind === 'closed') {
    if (verdict.hits.length === 0) {
      await recordProcessed(client, { ...base, listingId: null, outcome: 'no_match' });
      return 'no_match';
    }
    await recordProcessed(client, { ...base, listingId: verdict.hits.length === 1 ? verdict.hits[0].id : null, outcome: 'closed_report', note: `listing ids ${verdict.hits.map((h) => h.id).join(',')}` });
    return 'closed_report';
  }
  if (verdict.outcome === 'no_match') {
    await recordProcessed(client, { ...base, listingId: null, outcome: 'no_match' });
    return 'no_match';
  }
  if (verdict.outcome === 'ambiguous') {
    await recordProcessed(client, { ...base, listingId: null, outcome: 'ambiguous', note: `${verdict.reason}; listing ids ${verdict.hits.map((h) => h.id).join(',')}` });
    return 'ambiguous';
  }
  // MARKED: the status write, its event, the notes line, the nudge completion and the ledger row are ONE boundary
  // (dry-run-aware, see `wrap`), so a crash leaves nothing or everything. The write is guarded by the status
  // the listing was read with; a listing that changed since is left alone and recorded as `race`.
  const target = /** @type {RejectionListing} */ (verdict.listing);
  const day = (msg.receivedAt ?? new Date()).toISOString().slice(0, 10);
  const line = `Rejected by email ${day}: ${msg.subject}`.replace(/\s+/g, ' ').slice(0, 200);
  return wrap(client, async (c) => {
    const upd = await c.query(
      `UPDATE ic_job_listings
          SET status = 'lost',
              notes = CASE WHEN coalesce(notes, '') = '' THEN $3::text ELSE notes || E'\\n' || $3::text END
        WHERE id = $1 AND status IS NOT DISTINCT FROM $2
        RETURNING id`,
      [target.id, target.status, line],
    );
    if (upd.rowCount === 0) {
      await recordProcessed(c, { ...base, listingId: target.id, outcome: 'race', note: `status changed from ${target.status}` });
      return 'race';
    }
    await recordEvent(c, { listingId: target.id, kind: 'status', fromStatus: target.status, toStatus: 'lost', note: line, actor: 'apply', runId: null });
    const apps = await c.query('SELECT id FROM ic_job_applications WHERE listing_id = $1', [target.id]);
    for (const a of apps.rows) await completeNudge(c, Number(a.id), logError);
    await recordProcessed(c, { ...base, listingId: target.id, outcome: 'marked', note: verdict.reason });
    return 'marked';
  });
}

/**
 * @typedef {Object} RunMailConfirmResult
 * @property {boolean} ok
 * @property {number} code 0 ok, 1 auth or fatal failure
 * @property {string|null} google_auth_state classification slug (mirrors runRemind's own field), or null on success
 * @property {number} candidates
 * @property {number} messages_seen
 * @property {number} already_processed
 * @property {Record<string, number>} outcomes outcome string -> count
 * @property {string|null} reason set only on a non-auth early exit (e.g. no candidates)
 */

/**
 * @param {{ client: import('pg').ClientBase, tokenFile: string|null|undefined, fetch?: typeof fetch,
 *   now?: Date, windowDays?: number, log?: (f: Record<string, unknown>) => void, logError?: (f: Record<string, unknown>) => void,
 *   deps?: { readTokenFile?: Function, makeOAuthClient?: Function, getAccessToken?: Function },
 *   dryRun?: boolean }} o dryRun (default false): see the module doc comment's DRY-RUN CORRECTNESS
 *   section. Pass true ONLY when `client` is already inside an outer transaction the CALLER opened and
 *   will itself roll back after this call returns (bin/confirm.js --dry-run) -- every per-message DB
 *   boundary this function's helpers open then uses a SAVEPOINT instead of a real transaction, so this
 *   call's own commits can never touch that outer transaction early. Passing true without such an outer
 *   transaction already open makes every SAVEPOINT fail outright (a loud error, not silent data loss).
 * @returns {Promise<RunMailConfirmResult>}
 */
export async function runMailConfirm(o) {
  const log = o.log ?? (() => {});
  const dryRun = o.dryRun ?? false;
  const logError = o.logError ?? (() => {});
  const fetchFn = o.fetch ?? fetch;
  const windowDays = o.windowDays ?? MAILBOX_WINDOW_DAYS;

  const candidates = await loadCandidates(o.client);
  // Spec item 5 (D5 fix): the pool also includes unconfirmed submits.
  const unconfirmed = await loadUnconfirmedCandidates(o.client);
  const rej = await loadRejectionContext(o.client);
  log({ evt: 'confirm_candidates_loaded', count: candidates.length, unconfirmed: unconfirmed.length, rejection_listings: rej.listings.length });
  if (candidates.length === 0 && unconfirmed.length === 0 && rej.listings.length === 0) {
    return { ok: true, code: 0, google_auth_state: null, candidates: 0, messages_seen: 0, already_processed: 0, outcomes: {}, reason: 'no_candidates' };
  }

  if (!o.tokenFile) {
    return { ok: false, code: 1, google_auth_state: 'no_token_file', candidates: candidates.length, messages_seen: 0, already_processed: 0, outcomes: {}, reason: null };
  }
  const { state, accessToken } = await classifyAndConnect(o.tokenFile, { gmailRead: true }, o.deps ?? {});
  if (state.state !== 'ok' || !accessToken) {
    logError({ evt: 'confirm_auth_failed', google_auth_state: state.state });
    return { ok: false, code: 1, google_auth_state: state.state, candidates: candidates.length, messages_seen: 0, already_processed: 0, outcomes: {}, reason: null };
  }

  const authHeader = { Authorization: `Bearer ${accessToken}` };
  // Broad, keyword-based query (documented blind spot: a mail whose subject/body matches none of these
  // words is invisible to this job -- the unconditional 5-day nudge, amended decision 5, is the
  // mitigation, exactly the same shape as gmail.js's own alert-sender-allowlist blind spot).
  const q = `newer_than:${windowDays}d -in:sent (subject:application OR subject:applying OR subject:candidacy OR "thank you for applying" OR "your application" OR "application status" OR "not moving forward" OR "position has been filled" OR "other candidates" OR "another candidate" OR "regret to inform" OR "not selected" OR "not be proceeding")`;

  let messagesSeen = 0;
  let alreadyProcessedCount = 0;
  /** @type {Record<string, number>} */
  const outcomes = {};
  const bump = (/** @type {string} */ k) => { outcomes[k] = (outcomes[k] ?? 0) + 1; };

  /** @type {string|null} */
  let pageToken = null;
  for (let page = 1; page <= MAX_PAGES; page++) {
    const listUrl = new URL(GMAIL_MESSAGES_URL);
    listUrl.searchParams.set('q', q);
    listUrl.searchParams.set('maxResults', String(LIST_PAGE_SIZE));
    if (pageToken) listUrl.searchParams.set('pageToken', pageToken);
    /** @type {Response} */
    let listRes;
    try {
      listRes = await fetchFn(listUrl.toString(), { headers: authHeader });
    } catch (err) {
      logError({ evt: 'confirm_list_network_error', ...errFieldsLite(err) });
      break;
    }
    if (listRes.status === 401) {
      logError({ evt: 'confirm_list_401' });
      break;
    }
    if (listRes.status !== 200) {
      logError({ evt: 'confirm_list_bad_status', status: listRes.status });
      break;
    }
    /** @type {any} */
    const listJson = await listRes.json();
    const ids = Array.isArray(listJson.messages) ? listJson.messages.map((/** @type {any} */ m) => String(m.id)) : [];

    for (const id of ids) {
      messagesSeen++;
      if (await alreadyProcessed(o.client, id)) {
        alreadyProcessedCount++;
        continue;
      }
      /** @type {Response} */
      let getRes;
      try {
        getRes = await fetchFn(`${GMAIL_MESSAGES_URL}/${id}?format=full`, { headers: authHeader });
      } catch (err) {
        logError({ evt: 'confirm_get_network_error', message_id: id, ...errFieldsLite(err) });
        continue; // one bad message never aborts the run; it is simply retried next time (not recorded processed)
      }
      if (getRes.status === 401) {
        logError({ evt: 'confirm_get_401', message_id: id });
        continue;
      }
      if (getRes.status !== 200) {
        logError({ evt: 'confirm_get_bad_status', message_id: id, status: getRes.status });
        continue;
      }
      /** @type {any} */
      let msgJson;
      try {
        msgJson = await getRes.json();
      } catch (err) {
        logError({ evt: 'confirm_get_bad_json', message_id: id, ...errFieldsLite(err) });
        continue;
      }
      const subject = headerValue(msgJson.payload, 'Subject') ?? '';
      const fromName = fromDisplayName(headerValue(msgJson.payload, 'From'));
      /** @type {{ text: string|null, html: string|null }} */
      const parts = { text: null, html: null };
      collectBodyParts(msgJson.payload, parts);

      // Gmail's internalDate (ms since epoch, as a string): the received time the C7 window is checked on.
      const internal = Number(msgJson.internalDate);
      const receivedAt = Number.isFinite(internal) && internal > 0 ? new Date(internal) : null;
      try {
        const outcome = await handleMessage(o.client, { messageId: id, subject, text: parts.text ?? '', html: parts.html ?? '', fromName, receivedAt }, candidates, log, logError, dryRun, unconfirmed, rej);
        bump(outcome);
      } catch (err) {
        // A single message's handling failing (e.g. a state-machine VALIDATION race) never aborts the
        // run and is never recorded processed -- it is simply retried on the next run.
        const f = err instanceof JobSearchError ? { err_code: err.code, err_message: err.message.slice(0, 300) } : errFieldsLite(err);
        logError({ evt: 'confirm_message_failed', message_id: id, ...f });
      }
    }

    pageToken = typeof listJson.nextPageToken === 'string' ? listJson.nextPageToken : null;
    if (!pageToken) break;
  }

  log({ evt: 'confirm_done', messages_seen: messagesSeen, already_processed: alreadyProcessedCount, outcomes });
  return {
    ok: true, code: 0, google_auth_state: null, candidates: candidates.length,
    messages_seen: messagesSeen, already_processed: alreadyProcessedCount, outcomes, reason: null,
  };
}
