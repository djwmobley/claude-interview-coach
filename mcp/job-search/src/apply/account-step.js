// @ts-check
/**
 * The scripted employer-site account step (PR C2). The model never sees it, the same as Workday.
 *
 * accountStep(cap, ctx, { source, acct, skipHost }) is entered ONLY from the three company_site park points
 * (login_wall, revealed_no_form, account_wall) and returns:
 *   null                    no account context (no email in the bank, no ctx.credentialsFor or ctx.gmailCodeFor,
 *                           an identity-provider host, or the credential store is unavailable): the caller parks
 *                           exactly as it did before this PR;
 *   { outcome: 'continue' } the account step finished; the page loop re-reads the page;
 *   { outcome: 'needs_human', pendingQuestion }  a park with a reason in pendingQuestion.assisted_reason.
 *
 * Rules (spec C2, A8 to A11, B5 to B9, D1, D2):
 *   - sign in or create is decided by the credential store, never by the page: a saved credential means
 *     sign_in, none means create. A wrong panel needs exactly ONE control named for the other panel.
 *   - the credential is keyed by the host the account form loaded on (ctx.credentialsFor(formHost)).
 *   - create: extra required fields park BEFORE anything is saved; the password is generated and saved to the
 *     credential store BEFORE any field is filled; a rejection KEEPS the credential; "account already exists"
 *     right after our own write KEEPS it (never deleted) and parks account_exists_credential_kept.
 *   - codes: record sentAfterMs at the click that triggers the email, poll Gmail 6 times 15 s apart, take the
 *     newest eligible message once (spent ids are never typed again).
 *   - passwords: filled with cap.fill only, never logged, never in a pendingQuestion; every fill error is
 *     rethrown WITHOUT its value; the password inputs are cleared on every exit (finally), before the caller
 *     takes any screenshot.
 *   - one account attempt per run: a second entry parks account_loop.
 * A captcha is never solved here: the landing checks detect and park it before this step is reached.
 */
import { classifyAccountForm, isEmail, isCodeField, THIRD_PARTY_RE, FIRST_NAME_RE, LAST_NAME_RE } from './account-form.js';
import { detectCaptcha, captchaPark } from './captcha.js';
import { pickCodeMessage } from './account-code.js';
import { isGmailAuthReason } from './gmail-verify.js';

const PW_SEL = 'input[type="password"]';
const pwAt = (/** @type {number} */ i) => `${PW_SEL}:visible >> nth=${i}`;
const CLICKABLE_SEL = 'button, [role="button"], a[role="button"], input[type="submit"], input[type="button"]';
const ERROR_SEL = '[role="alert"], .error, .errors, .field-error, .form-error, .error-message, [class*="error" i]:not(input)';

const POLLS = 6;
const POLL_GAP_MS = 15000;
const OBSERVE_POLLS = 4;
const OBSERVE_GAP_MS = 1000;
/** Extra reads of the first account form when it reads unclear (a page still rendering), and the gap between them. */
const FIRST_READ_RETRIES = 4;
const FIRST_READ_GAP_MS = 750;
const MAX_STEPS = 8;

const EXISTS_RE = /\b(?:account|user|e-?mail|address)\b[^.]{0,50}\b(?:already (?:exists?|registered|in use|taken|associated|been (?:registered|taken|used))|is taken)\b/i;
const SIGN_IN_TOGGLE_RE = /sign in|log in|login/i;
const CREATE_TOGGLE_RE = /create|register|sign up/i;
// A password-recovery control is never the sign-in/create-account toggle, even when its text says "create"
// ("Create or reset your password") or "sign in" ("Trouble signing in?").
const RECOVERY_RE = /forgot|reset|recover|trouble|can'?t (?:sign|log)|unable to|need help|password/i;
const SIGN_IN_SUBMIT_RE = /^(?:sign in|log in|login|continue|next)\b/i;
const CREATE_SUBMIT_RE = /\b(?:create|register|sign up|join|continue|next)\b/i;
const CODE_SUBMIT_RE = /\b(?:verify|continue|confirm|next|sign in|log in)\b/i;
const NEXT_RE = /^(?:next|continue)\b[^a-z0-9]*$/i;
const PROFILE_SUBMIT_RE = /^(?:create account|create|continue|next)\b/i;
/** Marker text of a snapshot field, the same shape the classifier reads. @param {any} f */
const fieldTextOf = (f) => [f.label, f.name, f.id, f.placeholder].map((s) => String(s ?? '')).join(' ');

/**
 * Checkbox text: label, name, id, lowercased (NFKC) with whitespace collapsed, matched case-insensitively.
 * CONSENT_BOX_RE ticks; MARKETING_BOX_RE (checked first) never does, even when consent words are also present.
 * @param {any} f
 */
const checkboxTextOf = (f) => fieldTextOf(f).normalize('NFKC').replace(/\s+/g, ' ').toLowerCase().trim();
// CONSENT_BOX_RE (the only pattern that ticks) needs an agreement verb that governs a terms, privacy or policy document
// in the same clause (no . ; : ! ? , or bracket between them, at most 80 characters apart). MARKETING_BOX_RE wins over it.
// Both run on checkboxTextOf (NFKC, whitespace collapsed, lowercased). Anything else parks as account_profile_incomplete.
const CONSENT_BOX_RE = /\b(?:agree|accept|acknowledge|have read|read and understood)\b[^.;:!?,()[\]]{0,80}?\b(?:terms(?: of (?:use|service))?|terms and conditions|privacy|policy)\b/i;
const MARKETING_BOX_RE = /cookies?|newsletter|marketing|offers|promotions?|subscri|alerts|updates|text me|\bsms\b|partners|receive|e-?mail|communicat|contact|opt[\s-]?in|recommend|inform|news|\bsend\b|\bshare\b|\bsharing\b|posted|\bmatch|keep me|stay in touch|hear from|notif|\btalent\b|\bsimilar\b|\bfuture\b|considered for|added to|\bjobs? (?:alerts?|matches)\b/i;
// Pure-consent tail (failure is the default): after the CONSENT_BOX_RE match, the rest of the label must be only
// punctuation, "(required)", a continuation of the document name ("and conditions", "of use", "policy", "notice"...) or an
// organization/scope tail ("of" plus 1 to 6 plain words, or "for this application|role|position|job|opportunity"). Any other text (a second commitment) parks the box.
const TAIL_PUNCT = String.raw`[\s.,;:*!]*`;
const TAIL_DOC = String.raw`(?:policy|policies|notice|statement|and conditions|and use|of use|of service|and (?:the )?(?:privacy|cookie|data protection)(?: and (?:privacy|cookie))? (?:policy|notice|statement)|and (?:privacy|cookie)|and terms(?: of (?:use|service)| and conditions)?)`;
const TAIL_WORD = String.raw`(?!(?:and|or|to|join|sign|add|send|keep|let|allow|consent|agree|want|would|wish|contact|share|be|receive|hear|get)\b)[\p{L}\p{N}.'-]+`;
const TAIL_SCOPE = String.raw`(?:of(?:\s+${TAIL_WORD}){1,6}|for this (?:application|role|position|job|opportunity))`;
const PURE_TAIL_RE = new RegExp(String.raw`^(?:${TAIL_PUNCT}(?:${TAIL_DOC}|${TAIL_SCOPE}|\(required\)))*${TAIL_PUNCT}$`, 'iu');
/** True when a label that matches CONSENT_BOX_RE has only an allowed tail after the match. @param {string} t */
const isPureConsent = (t) => {
  const m = CONSENT_BOX_RE.exec(t);
  return m !== null && PURE_TAIL_RE.test(t.slice(m.index + m[0].length));
};

/** @param {unknown} v @param {number} n */
const clip = (v, n) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, n);

// Evidence redaction. A path segment that looks like a token (16+ of [A-Za-z0-9_-], 6+ consecutive digits, a hex/UUID
// string, or 8+ characters mixing letters and digits) becomes <redacted>; labels and control names lose email addresses (<email>) and digit runs of 6+ digits total, separators allowed (<digits>).
const TOKEN_SEG_RE = /^(?:[A-Za-z0-9_-]{16,}|.*\d{6,}.*|[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}|[0-9a-fA-F]{8,}|(?=.*[A-Za-z])(?=.*\d)[A-Za-z0-9_-]{8,})$/;
/** @param {unknown} p */
const redactPath = (p) => String(p ?? '').split('/').map((seg) => (TOKEN_SEG_RE.test(seg) ? '<redacted>' : seg)).join('/');
/** @param {unknown} s */
const redactText = (s) => String(s ?? '').replace(/[^\s@<>()[\]",;:]+@[^\s@<>()[\]",;:]+/g, '<email>').replace(/\d(?:[\s.-]?\d){5,}/g, '<digits>');

/**
 * Evidence of what the account step saw: shapes only. Field summaries carry type, autocomplete, a label clipped to 60
 * characters and required; control names are clipped to 40. Never a field value, typed text, credential or query string.
 * @param {any} snap
 */
function summarizeSnap(snap) {
  const forms = snap && Array.isArray(snap.forms) ? snap.forms : [];
  /** @type {Array<{ type: string, autocomplete: string, label: string, required: boolean }>} */
  const fields = [];
  /** @type {string[]} */
  const controls = [];
  let passwordCount = 0;
  for (const f of forms) {
    passwordCount += Number(f?.passwordCount) || 0;
    for (const fl of Array.isArray(f?.fields) ? f.fields : []) {
      if (fields.length < 20) fields.push({ type: clip(fl?.type, 20), autocomplete: clip(fl?.autocomplete, 30), label: clip(redactText(fl?.label), 60), required: fl?.required === true });
    }
    for (const c of Array.isArray(f?.controls) ? f.controls : []) {
      if (controls.length < 12) controls.push(clip(redactText(c?.text), 40));
    }
  }
  return { formCount: forms.length, passwordCount, fields, controls };
}

/**
 * @param {{ source: string, attempt: number, cls: string|null, snap: any, host: string, path: string }} trace
 * @param {string} step @param {Record<string, unknown>} [extra]
 */
function evidenceOf(trace, step, extra = {}) {
  return { step, classification: trace.cls, source: trace.source, attempt: trace.attempt, host: trace.host, path: clip(redactPath(trace.path), 80), ...summarizeSnap(trace.snap), ...extra };
}

/** Normalized control name, the same shape CLICK_SINGLE_FN compares. @param {unknown} s */
const norm = (s) => String(s ?? '').normalize('NFKC').replace(/\s+/g, ' ').toLowerCase().trim().replace(/[\s.,;:!?…>›→»]+$/g, '').trim();
/** CSS attribute value escape. @param {string} v */
const esc = (v) => v.replace(/\\/g, '\\\\').replace(/"/g, '\\"');

/**
 * @param {any} ctx
 * @param {string} reason
 * @param {string} label
 * @param {Record<string, unknown>} [extra]
 */
function park(ctx, reason, label, extra = {}) {
  return { outcome: /** @type {const} */ ('needs_human'), pendingQuestion: { kind: 'unrecognized_page', label, page_url: ctx.applyUrl ?? null, assisted_reason: reason, ...extra } };
}

/**
 * A park that points at the saved credential (kind 'credential' needs a username: the account email, never a password).
 * @param {any} ctx @param {string} reason @param {string} label @param {string} target @param {string} username
 */
function parkCredential(ctx, reason, label, target, username) {
  return { outcome: /** @type {const} */ ('needs_human'), pendingQuestion: { kind: 'credential', target, username, label, page_url: ctx.applyUrl ?? null, assisted_reason: reason } };
}

/** A selector for a snapshot field: id, then name, then the type. @param {any} f @param {string} [fallback] */
function fieldSelector(f, fallback = 'input:visible >> nth=0') {
  if (f && f.id) return `[id="${esc(String(f.id))}"]`;
  if (f && f.name) return `[name="${esc(String(f.name))}"]:visible >> nth=0`;
  if (f && f.type === 'email') return 'input[type="email"]:visible >> nth=0';
  return fallback;
}

/**
 * cap.fill with the value never escaping: any error is rethrown with a fixed message (B9).
 * @param {any} cap @param {string} selector @param {string} value @param {string} what
 */
async function safeFill(cap, selector, value, what) {
  try {
    await cap.fill(selector, value);
  } catch {
    throw new Error(`account step: filling the ${what} field failed`);
  }
}

/** Empty every visible password input. Best effort, never throws. @param {any} cap */
async function clearPasswords(cap) {
  try {
    const els = await cap.waitFor(PW_SEL, { all: true, optional: true, state: 'visible', timeoutMs: 300 });
    const n = Array.isArray(els) ? Math.min(els.length, 4) : 0;
    for (let i = 0; i < n; i += 1) {
      try { await cap.fill(pwAt(i), ''); } catch { /* a field that vanished is already clear */ }
    }
  } catch { /* nothing to clear */ }
}

/**
 * @param {any} cap
 * @param {any} ctx
 * @param {{ source: 'login_wall'|'revealed_no_form'|'account_wall'|'apply_form_no_file', acct: { used: boolean }, skipHost?: (host: string) => boolean, gate?: boolean, formId?: string|null }} opts
 *   gate: apply_form_no_file: the caller's "apply" signal (form id, URL path or form action), false returns null untouched. revealed_no_form: true (apply signal and same host as before the click) lets an identifier form through; otherwise it stays unclear.
 * @returns {Promise<null | { outcome: 'continue' } | { outcome: 'needs_human', pendingQuestion: any }>}
 */
export async function accountStep(cap, ctx, opts) {
  const trace = { source: String(opts?.source ?? ''), attempt: 0, cls: /** @type {string|null} */ (null), snap: /** @type {any} */ (null), host: '', path: '', emit: /** @type {(step: string, extra?: Record<string, unknown>) => void} */ (() => {}) };
  const r = await accountStepInner(cap, ctx, opts, trace);
  // Every park carries its evidence in the pending question (persisted with the park) and in the run log.
  if (r && r.outcome === 'needs_human' && r.pendingQuestion && typeof r.pendingQuestion === 'object') {
    const ev = evidenceOf(trace, 'park', { reason: String(r.pendingQuestion.assisted_reason ?? '') });
    r.pendingQuestion.evidence = ev;
    if (typeof ctx?.log === 'function') ctx.log({ evt: 'account_step', outcome: 'evidence', ...ev });
  }
  return r;
}

/** @param {any} cap @param {any} ctx @param {any} opts @param {any} trace */
async function accountStepInner(cap, ctx, opts, trace) {
  const email = typeof ctx?.profile?.email === 'string' ? ctx.profile.email.trim() : '';
  if (!email.includes('@') || typeof ctx.credentialsFor !== 'function' || typeof ctx.gmailCodeFor !== 'function') return null;
  if (opts.source === 'apply_form_no_file' && opts.gate !== true) return null;
  const acct = opts.acct;
  if (acct.used) {
    return park(ctx, 'account_loop', 'A sign-in or account step was already tried in this run and the page still asks for one; nothing more is attempted. Apply by hand.');
  }
  /** @param {Record<string, unknown>} f */
  const log = (f) => { if (typeof ctx.log === 'function') ctx.log({ evt: 'account_step', ...f }); };
  trace.emit = (step, extra = {}) => log({ outcome: 'evidence', ...evidenceOf(trace, step, extra) });
  const now = typeof ctx.nowMs === 'function' ? ctx.nowMs : Date.now;
  const sleep = typeof ctx.sleep === 'function' ? ctx.sleep : (/** @type {number} */ ms) => new Promise((r) => { setTimeout(r, ms); });

  const state = await cap.pageState();
  let formHost = '';
  let formPath = '';
  try { const u = new URL(String(state.url)); formHost = u.hostname.toLowerCase(); formPath = u.pathname; trace.host = formHost; trace.path = formPath; } catch { formHost = ''; }
  if (!formHost) return park(ctx, 'account_form_unclear', 'The page address could not be read; the account form was not touched. Apply by hand.');
  if (typeof opts.skipHost === 'function' && opts.skipHost(formHost)) return null;

  let creds;
  try {
    creds = ctx.credentialsFor(formHost);
  } catch {
    log({ outcome: 'host_not_storable' });
    return park(ctx, 'account_form_unclear', 'The account form is on a host a credential cannot be saved for (an IP address or a port); it was not touched. Apply by hand.');
  }
  /** @type {{ username: string, password: string }|null} */
  let credential = null;
  try {
    const stored = await creds.read();
    if (stored && typeof stored.username === 'string' && typeof stored.password === 'string') credential = { username: stored.username, password: stored.password };
  } catch {
    log({ outcome: 'store_unavailable' });
    return null;
  }

  acct.used = true;
  log({ outcome: 'enter', source: opts.source, saved_credential: credential !== null });
  try {
    return await drive({ cap, ctx, opts, email, formHost, formPath, creds, credential, log, now, sleep, trace });
  } finally {
    await clearPasswords(cap);
  }
}

/**
 * @param {{ cap: any, ctx: any, opts: any, email: string, formHost: string, formPath: string, creds: any, credential: {username: string, password: string}|null, log: (f: Record<string, unknown>) => void, now: () => number, sleep: (ms: number) => Promise<void>, trace: any }} d
 */
async function drive(d) {
  const { cap, ctx, creds, formHost, log, now, sleep, trace } = d;
  /** Record one classification: it becomes the trace a later park reports, and is logged. @param {string} step @param {any} snap @param {string} cls */
  const note = (step, snap, cls) => { trace.snap = snap; trace.cls = cls; trace.emit(step); };
  let credential = d.credential;
  let didIdentifier = false;
  let didSignIn = false;
  let didCreate = false;
  /** The time of the click that triggered the email. */
  let triggerMs = /** @type {number|null} */ (null);
  const spent = new Set();

  const credPark = (/** @type {string} */ reason, /** @type {string} */ label) => parkCredential(ctx, reason, label, creds.target, credential?.username ?? d.email);
  const signInRejected = () => credPark('account_sign_in_rejected', 'The saved credential was rejected at sign-in (no second account is created). Update the saved password for this site, then resume.');
  const createRejected = () => credPark('account_create_rejected', `Account creation was rejected; credential saved; account may not exist (saved as ${creds.target}). Sign in by hand or fix the saved password, then resume.`);
  const codeRejected = () => park(ctx, 'account_code_rejected', 'The emailed code was rejected; nothing more is typed. Apply by hand.');
  const unclear = () => park(ctx, 'account_form_unclear', 'The account form is not one this flow can read with certainty; nothing was submitted. Apply by hand.');

  /** @returns {Promise<any>} */
  const read = async () => {
    const snap = await cap.accountFormState();
    return snap;
  };
  /** Click the one control in `texts` matching `re`; null when there is not exactly one. @param {string[]} texts @param {RegExp} re */
  const uniqueMatch = (texts, re) => {
    const hits = texts.filter((t) => re.test(t.trim()));
    return hits.length === 1 ? hits[0] : null;
  };
  /** The exists phrase already on the page at the last submit (null when none); only a different phrase afterward counts. @type {string|null} */
  let preSubmitExists = null;
  /** Submit the form: the one matching control, else Enter in `enterSel`. @param {any} form @param {RegExp} re @param {string} enterSel */
  const submit = async (form, re, enterSel) => {
    // A third-party sign-in button ("Continue with Google") is never the submit control, even when it matches `re`.
    const texts = (Array.isArray(form.controls) ? form.controls : []).map((/** @type {any} */ c) => String(c?.text ?? '')).filter((/** @type {string} */ t) => !THIRD_PARTY_RE.test(t));
    const hit = uniqueMatch(texts, re);
    try { preSubmitExists = EXISTS_RE.exec(String((await cap.pageState()).text ?? ''))?.[0] ?? null; } catch { preSubmitExists = null; }
    triggerMs = now();
    // A control the snapshot found as a custom element carries `sel`: click it by that tag (resolved through open shadow roots).
    const tagged = (Array.isArray(form.controls) ? form.controls : []).filter((/** @type {any} */ c) => c && c.sel && String(c.text ?? '') === hit);
    if (hit && tagged.length === 1) {
      try {
        await cap.click(String(tagged[0].sel));
        if (typeof cap.settle === 'function') await cap.settle(5000);
        return;
      } catch { /* fall through to the text click, then Enter */ }
    }
    if (hit) {
      const r = await cap.clickSingle(CLICKABLE_SEL, { names: [norm(hit)] });
      if (r && r.clicked) { if (typeof cap.settle === 'function') await cap.settle(5000); return; }
    }
    await cap.press(enterSel, 'Enter');
    if (typeof cap.settle === 'function') await cap.settle(5000);
  };

  /** Poll the page after a submit until the form class changes, an error shows, or the polls run out. @param {string} submitted */
  const observe = async (submitted) => {
    /** @type {{ snap: any, cls: string, error: boolean, exists: boolean }} */
    let last = { snap: null, cls: submitted, error: false, exists: false };
    for (let i = 0; i < OBSERVE_POLLS; i += 1) {
      const snap = await read();
      const cls = classifyAccountForm(snap, { source: 'login_wall', profile: true });
      const text = String((await cap.pageState()).text ?? '');
      const found = EXISTS_RE.exec(text)?.[0] ?? null;
      const exists = found !== null && found !== preSubmitExists;
      const err = Boolean(await cap.waitFor(ERROR_SEL, { optional: true, state: 'visible', timeoutMs: 300 }));
      last = { snap, cls, error: err, exists };
      if (cls !== submitted || err || exists) break;
      if (i < OBSERVE_POLLS - 1) await sleep(OBSERVE_GAP_MS);
    }
    return last;
  };

  /** Click the one toggle control for `want` ('sign_in' | 'create'); null on success, else a park. @param {'sign_in'|'create'} want */
  const toggleTo = async (want) => {
    const re = want === 'sign_in' ? SIGN_IN_TOGGLE_RE : CREATE_TOGGLE_RE;
    const listed = await cap.listControls();
    const base = (listed.controls ?? []).filter((/** @type {any} */ c) => re.test(String(c.name)) && !THIRD_PARTY_RE.test(String(c.name)));
    const nonRecovery = base.filter((/** @type {any} */ c) => !RECOVERY_RE.test(String(c.name)));
    const hits = nonRecovery.length ? nonRecovery : base;
    if (hits.length !== 1) {
      return park(ctx, 'account_toggle_missing', `The page shows the ${want === 'sign_in' ? 'create-account' : 'sign-in'} form and has no single control for the other one; nothing was filled. Apply by hand.`);
    }
    const r = await cap.clickSingle(`[data-jobsearch-ctl="${listed.nonce}:${hits[0].idx}"]`, {});
    if (!r || !r.clicked) return park(ctx, 'account_toggle_missing', 'The sign-in or create-account control could not be clicked; nothing was filled. Apply by hand.');
    if (typeof cap.settle === 'function') await cap.settle(5000);
    const againSnap = await read();
    const again = classifyAccountForm(againSnap, { source: 'login_wall', profile: true });
    note('toggle', againSnap, again);
    if (again !== want) return park(ctx, 'account_toggle_missing', 'The page did not switch to the expected form; nothing was filled. Apply by hand.');
    return null;
  };

  /** @param {any} snap @returns {any} the one visible form */
  const formOf = (snap) => snap.forms[0];
  /** @param {any} form @returns {any} the one email field */
  const emailOf = (form) => form.fields.find((/** @type {any} */ f) => isEmail(f));

  /** Fill and submit sign-in with the saved credential. */
  const doSignIn = async (/** @type {any} */ snap) => {
    const form = formOf(snap);
    const c = /** @type {{ username: string, password: string }} */ (credential);
    log({ action: 'sign_in' });
    trace.emit('sign_in');
    await safeFill(cap, fieldSelector(emailOf(form)), c.username, 'email');
    await safeFill(cap, pwAt(0), c.password, 'password');
    didSignIn = true;
    await submit(form, SIGN_IN_SUBMIT_RE, pwAt(0));
  };

  /** Create: extra required fields park first; then generate, SAVE, fill, submit. @returns {Promise<any>} a park, or null once submitted */
  const doCreate = async (/** @type {any} */ snap) => {
    const form = formOf(snap);
    const em = emailOf(form);
    const extras = form.fields.filter((/** @type {any} */ f) => f !== em && f.required === true);
    if (extras.length > 0) {
      log({ outcome: 'create_extra_fields', count: extras.length });
      return park(ctx, 'account_create_rejected', 'The account form asks for more than an email and a password; nothing was saved or filled. Create the account by hand.');
    }
    const password = creds.generatePassword();
    try {
      await creds.write(d.email, password);
    } catch {
      log({ outcome: 'store_write_failed' });
      return { storeFailed: true };
    }
    credential = { username: d.email, password };
    log({ action: 'create' });
    trace.emit('create');
    await safeFill(cap, fieldSelector(em), d.email, 'email');
    await safeFill(cap, pwAt(0), password, 'password');
    if ((Number(form.passwordCount) || 0) >= 2) await safeFill(cap, pwAt(1), password, 'password');
    didCreate = true;
    await submit(form, CREATE_SUBMIT_RE, pwAt(0));
    return null;
  };

  /**
   * The follow-on profile form: first name, last name, phone from the profile, the one consent box, then the one
   * submit control. A captcha parks before the click (never clicked). Still on the form afterward: park with its error text.
   * @returns {Promise<any>} a park, or { outcome: 'continue' } once the page moved on
   */
  const doProfile = async (/** @type {any} */ snap) => {
    const form = formOf(snap);
    const fields = Array.isArray(form.fields) ? form.fields : [];
    const incomplete = (/** @type {string} */ why) => park(ctx, 'account_profile_incomplete', `The profile form could not be completed (${why}); nothing was submitted. Apply by hand.`);
    const first = fields.find((/** @type {any} */ f) => FIRST_NAME_RE.test(fieldTextOf(f)));
    const last = fields.find((/** @type {any} */ f) => LAST_NAME_RE.test(fieldTextOf(f)));
    const phone = fields.find((/** @type {any} */ f) => f.type === 'tel' || /phone|mobile|telephone/i.test(fieldTextOf(f)));
    const parts = String(ctx.profile?.fullName ?? '').trim().split(/\s+/).filter(Boolean);
    const phoneVal = String(ctx.profile?.phone ?? '').trim();
    const others = fields.filter((/** @type {any} */ f) => f !== first && f !== last && f !== phone && f.type !== 'checkbox' && f.required === true);
    if (!first || !last || parts.length < 2) return incomplete('no first and last name in the profile');
    if (others.length > 0) return incomplete('it asks for another required field');
    if (phone && !phoneVal && phone.required === true) return incomplete('no phone in the profile');
    // Checkboxes: only a box whose own label is consent and not marketing is ticked; marketing boxes stay unticked
    // (privacy-preserving default); a box that is neither parks, since consent cannot be told from a choice.
    const unchecked = await cap.waitFor('input[type="checkbox"]:not(:checked)', { all: true, optional: true, state: 'attached', timeoutMs: 300 });
    const boxes = Array.isArray(unchecked) ? unchecked.length : 0;
    const toTick = /** @type {any[]} */ ([]);
    // A custom checkbox (role=checkbox, a web component) is not matched by the native selector above; its snapshot field
    // says whether it is checked and carries `sel`.
    const customUnchecked = fields.filter((/** @type {any} */ f) => f.type === 'checkbox' && f.custom === true && f.checked !== true);
    if (boxes > 0 || customUnchecked.length > 0) {
      const cbs = fields.filter((/** @type {any} */ f) => f.type === 'checkbox' && (f.custom === true ? f.checked !== true : boxes > 0));
      if (cbs.length === 0) return incomplete('an unchecked checkbox is not identified');
      for (const f of cbs) {
        const t = checkboxTextOf(f);
        if (MARKETING_BOX_RE.test(t)) continue;
        const own = String(f.label ?? '').normalize('NFKC').replace(/\s+/g, ' ').toLowerCase().trim();
        if (!isPureConsent(own || t) || !(f.id || f.name || f.sel)) return incomplete('a checkbox is not identified as consent or marketing');
        toTick.push(f);
      }
    }
    const texts = (Array.isArray(form.controls) ? form.controls : []).map((/** @type {any} */ c) => String(c?.text ?? '')).filter((/** @type {string} */ t) => !THIRD_PARTY_RE.test(t));
    if (!uniqueMatch(texts, PROFILE_SUBMIT_RE)) return incomplete('no single submit control');

    log({ action: 'profile' });
    trace.emit('profile');
    await safeFill(cap, fieldSelector(first), parts[0], 'first name');
    await safeFill(cap, fieldSelector(last), parts.slice(1).join(' '), 'last name');
    if (phone && phoneVal) await safeFill(cap, fieldSelector(phone), phoneVal, 'phone');
    for (const f of toTick) {
      try { await cap.click(f.custom === true ? String(f.sel) : `${fieldSelector(f)}:not(:checked)`); } catch { return incomplete('the consent box could not be ticked'); }
    }
    let submitForm = form;
    if (toTick.some((/** @type {any} */ f) => f.custom === true)) {
      // A custom box is not trusted until the page reports it checked; the fresh read also refreshes every `sel`.
      const after = formOf(await read());
      const afterBoxes = (Array.isArray(after.fields) ? after.fields : []).filter((/** @type {any} */ f) => f.type === 'checkbox' && f.custom === true);
      for (const f of toTick.filter((/** @type {any} */ t) => t.custom === true)) {
        const same = afterBoxes.filter((/** @type {any} */ a) => a.label === f.label);
        if (same.length !== 1 || same[0].checked !== true) return incomplete('the consent box did not show as ticked');
      }
      submitForm = after;
    }
    if (await detectCaptcha(cap, { sleep: ctx.sleep })) return captchaPark(cap, ctx);
    await submit(submitForm, PROFILE_SUBMIT_RE, fieldSelector(first));
    const o = await observe('profile');
    if (o.cls === 'profile') {
      let shown = '';
      try { const e = await cap.waitFor(ERROR_SEL, { optional: true, state: 'visible', timeoutMs: 300 }); shown = String(e?.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 200); } catch { shown = ''; }
      log({ outcome: 'profile_rejected' });
      return park(ctx, 'account_profile_rejected', `The profile form is still showing after Create account${shown ? `: ${shown}` : ''}. Apply by hand.`);
    }
    return { outcome: /** @type {const} */ ('continue') };
  };

  /** Poll Gmail for the code, type it once, submit. @returns {Promise<any>} a park, or null once typed and submitted */
  const doCode = async (/** @type {any} */ snap) => {
    if (triggerMs === null) return unclear();
    const form = formOf(snap);
    const codeFld = form.fields.find((/** @type {any} */ f) => isCodeField(f));
    let sawLink = false;
    for (let i = 0; i < POLLS; i += 1) {
      if (i > 0) await sleep(POLL_GAP_MS);
      const r = await ctx.gmailCodeFor(formHost, triggerMs);
      if (!r || r.ok !== true) {
        const why = String(r && r.reason ? r.reason : 'gmail_error');
        log({ gmail_poll: i + 1, ok: false });
        if (isGmailAuthReason(why)) return park(ctx, 'account_gmail_auth', 'Gmail could not be read for the emailed code (re-authorize Google); nothing more is typed. Apply by hand or re-authorize and resume.');
        continue;
      }
      const messages = Array.isArray(r.messages) ? r.messages : [];
      log({ gmail_poll: i + 1, ok: true, messages: messages.length });
      const pick = pickCodeMessage(messages, { sentAfterMs: triggerMs, siteHost: formHost, spent });
      if (pick && 'code' in pick) {
        spent.add(pick.id);
        log({ action: 'code_typed' });
        await safeFill(cap, fieldSelector(codeFld, 'input:visible >> nth=0'), pick.code, 'code');
        await submit(form, CODE_SUBMIT_RE, fieldSelector(codeFld, 'input:visible >> nth=0'));
        return null;
      }
      if (pick && 'link' in pick) sawLink = true;
    }
    log({ outcome: 'code_not_found', link: sawLink });
    return park(ctx, 'account_code_not_found', sawLink
      ? 'The site emailed a confirmation link, not a code; this flow does not follow links. Confirm the account by hand, then resume.'
      : 'No emailed code arrived in time (or none was from this site); nothing more is typed. Apply by hand.', sawLink ? { link: true } : {});
  };

  let source = /** @type {'login_wall'|'revealed_no_form'|'account_wall'|'apply_form_no_file'|null} */ (d.opts.source);
  const formPath = String(d.formPath ?? '');
  /** @type {null|'identifier'|'sign_in'|'create'|'code'} */
  let last = null;
  for (let step = 0; step < MAX_STEPS; step += 1) {
    let snap;
    let cls;
    if (last === null) {
      const classifyFirst = (/** @type {any} */ sn) => classifyAccountForm(sn, source === 'apply_form_no_file'
        ? { source, profile: false, formId: String(d.opts.formId ?? ''), path: formPath }
        : source === 'revealed_no_form'
          ? { source, profile: false, gated: d.opts.gate === true, formId: String(d.opts.formId ?? ''), path: formPath }
          // A profile page may be the first read: with a live sign-in session the account wall lands straight on it. A
          // login or account wall is an account context; only an application form or a reveal may never be a profile.
          : { source: source ?? 'login_wall', profile: source === null || source === 'login_wall' || source === 'account_wall' });
      snap = await read();
      cls = classifyFirst(snap);
      trace.attempt = 1;
      // A sign-in page that is still rendering (the password field or a second control not yet shown) reads as unclear.
      // Re-read a few times, read-only, before treating the form as unreadable; a stable unclear form still parks.
      for (let i = 0; cls === 'unclear' && i < FIRST_READ_RETRIES; i += 1) {
        await sleep(FIRST_READ_GAP_MS);
        snap = await read();
        cls = classifyFirst(snap);
        trace.attempt = i + 2;
      }
      note('classify', snap, cls);
    } else {
      const o = await observe(last);
      snap = o.snap;
      cls = o.cls;
      trace.attempt += 1;
      note('classify', snap, cls);
      if (o.exists && last === 'create') {
        // Never delete: anti-enumeration wording can appear even when the site created the account.
        log({ outcome: 'account_exists', credential_kept: true });
        const existsLabel = `The page says an account may already exist for this email. The credential written this run was kept as ${creds.target} in case the account was created; if sign-in later fails, reset the password on the site.`;
        return parkCredential(ctx, 'account_exists_credential_kept', existsLabel, creds.target, d.email);
      }
      if (last === 'identifier') {
        if (o.cls === 'identifier' || o.cls === 'unclear') return unclear();
      } else if (o.error || o.cls === last) {
        if (last === 'create') return createRejected();
        if (last === 'sign_in') return signInRejected();
        return codeRejected();
      } else if (cls === 'unclear') {
        return { outcome: /** @type {const} */ ('continue') };
      }
    }
    source = null;

    // A follow-on profile form (name, phone, one consent box): filled from the profile, submitted, re-read.
    if (cls === 'profile') {
      log({ outcome: 'profile_form' });
      return doProfile(snap);
    }

    if (cls === 'identifier') {
      if (didIdentifier || last !== null && last !== 'identifier') return unclear();
      const form = formOf(snap);
      log({ action: 'identifier' });
      await safeFill(cap, fieldSelector(emailOf(form)), d.email, 'email');
      didIdentifier = true;
      triggerMs = now();
      const nextOf = (/** @type {any} */ fm) => (Array.isArray(fm?.controls) ? fm.controls : []).map((/** @type {any} */ c) => String(c?.text ?? '')).find((/** @type {string} */ t) => NEXT_RE.test(t.trim()));
      let next = nextOf(form);
      // A Next that stays hidden until an email is typed: re-read the form after the fill, a few short polls.
      for (let i = 0; !next && i < 4; i += 1) {
        await sleep(500);
        const again = await read();
        next = nextOf(again && Array.isArray(again.forms) && again.forms.length === 1 ? again.forms[0] : null);
      }
      const r = next ? await cap.clickSingle(CLICKABLE_SEL, { names: [norm(next)] }) : null;
      if (!r || !r.clicked) return unclear();
      if (typeof cap.settle === 'function') await cap.settle(5000);
      last = 'identifier';
      continue;
    }
    if (cls === 'code') {
      const p = await doCode(snap);
      if (p) return p;
      last = 'code';
      continue;
    }
    if (cls === 'sign_in' || cls === 'create') {
      const want = credential ? 'sign_in' : 'create';
      if (cls !== want) {
        const t = await toggleTo(want);
        if (t) return t;
        snap = await read();
      }
      if (want === 'sign_in') {
        if (didSignIn) return signInRejected();
        await doSignIn(snap);
        last = 'sign_in';
      } else {
        if (didCreate) return createRejected();
        const p = await doCreate(snap);
        if (p && p.storeFailed) return null;
        if (p) return p;
        last = 'create';
      }
      continue;
    }
    return unclear();
  }
  return unclear();
}
