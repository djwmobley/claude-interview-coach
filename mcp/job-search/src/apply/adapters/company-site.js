// @ts-check
/**
 * company_site apply adapter: the SCRIPTED, model-blind half of assisted careers-site apply (PR B). Same
 * seam as the Workday adapter: prepare(cap, ctx) gets the tab to the application form and nothing further;
 * src/apply/worker.js then hands the tab to the assisted_apply tool with the company_site profile
 * (src/apply/assisted/profiles/company-site.js). B always stops before Submit; Damian clicks it.
 *
 * prepare() parks, before any field is touched, on:
 *   - the landed URL failing gateApplyUrl (a deny host or unresolved), or classifying as a known ATS
 *     (handed to ctx.reroute when the worker supplies it, else parked as a reroute request);
 *   - a login, SSO, or identity-provider page (password field, sign-in text, identity-provider host);
 *   - an "already applied" or "thank you" page, or another application for the same normalizeTargetKey;
 *   - a verification page (ctx.verify, createVerifyCoordinator, pops and waits; a deferral parks);
 *   - a talent community, talent network, general application, job alert, or newsletter page;
 *   - no single application form (selectApplicationForm: none or a tie parks).
 * Three of those parks (a login wall, revealed fields that are not an application form, and a page the classifier
 * calls account_wall) first try the scripted account step (src/apply/account-step.js, PR C2) when the worker
 * supplies ctx.credentialsFor and ctx.gmailCodeFor; without them, or when the step returns null, they park as before.
 * It re-scopes the tab's route policy to the landed host (ctx.rescope) once the landing passes the gate.
 */
import { gateApplyUrl } from '../apply-target.js';
import { normalizeTargetKey } from '../../core/ready-link.js';
import { detectCaptcha, captchaPark } from '../captcha.js';
import { runConsentDismiss } from '../consent-dismiss.js';
import { COMPANY_SITE_FORM_SELECTOR } from '../assisted/profiles/company-site.js';
import { MAX_PAGE_STEPS, refuseControl, scriptedClosedAgrees } from '../company-site-page.js';
import { PAGE_TEXT_LIMIT, validatePageClass } from '../page-classifier.js';
import { accountStep } from '../account-step.js';

/** Hosts that are identity providers: a landing here is a sign-in wall, never a form to fill. */
export const IDP_HOST_SUFFIXES = Object.freeze([
  'accounts.google.com', 'login.microsoftonline.com', 'login.live.com', 'okta.com', 'oktapreview.com', 'auth0.com',
  'onelogin.com', 'pingidentity.com', 'login.salesforce.com', 'appleid.apple.com', 'id.atlassian.com',
]);

const LOGIN_TEXT_RE = /\b(?:sign in|log in|login)\b[^.]{0,60}\b(?:to (?:continue|apply|your account)|with (?:google|microsoft|linkedin|apple|sso))|\bsingle sign[- ]on\b|\bcontinue with (?:google|microsoft|linkedin|apple)\b|\b(?:sign|log) in with sso\b/i;
const APPLIED_TEXT_RE = /you(?:'ve| have) already applied|already applied (?:to|for) this|already submitted an application|\bthank you for applying\b|\bapplication (?:has been |was )?(?:submitted|received)\b|\bwe(?:'ve| have) received your application\b|\bthanks for applying\b/i;
const NAME_LABEL_RE = /\b(?:full name|first name|last name|your name|name)\b/i;
const EMAIL_LABEL_RE = /\be-?mail\b/i;
const RESUME_LABEL_RE = /\b(?:resume|r[eé]sum[eé]|cv|curriculum vitae)\b/i;

/** @param {string} host @param {string} suffix */
function hostIs(host, suffix) {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/** @param {string} host */
export function isIdentityProviderHost(host) {
  const h = String(host || '').toLowerCase().replace(/\.$/, '');
  return IDP_HOST_SUFFIXES.some((s) => hostIs(h, s));
}

/**
 * Pure classification of a landed page. First match wins; anything not recognized as a wall is 'form_candidate'.
 * @param {{ url: string, text: string, passwordFields?: number }} state
 * @returns {{ kind: 'login'|'applied'|'form_candidate' }}
 */
export function classifyLanding(state) {
  let host = '';
  try { host = new URL(state.url).hostname.toLowerCase(); } catch { /* unparseable stays a candidate; the URL gate parks it first */ }
  if (host && isIdentityProviderHost(host)) return { kind: 'login' };
  const text = String(state.text || '');
  if (APPLIED_TEXT_RE.test(text)) return { kind: 'applied' };
  const hasPassword = Number(state.passwordFields) > 0;
  if (hasPassword || LOGIN_TEXT_RE.test(text)) return { kind: 'login' };
  return { kind: 'form_candidate' };
}

const TALENT_COMMUNITY_RE = /talent\s+(?:community|network|pool)|join\s+(?:our|the)\s+(?:talent|network|community)|general\s+application|job\s+alerts?|(?:email|e-mail)\s+alerts?|news\s*letter/i;

/**
 * A talent community, talent network, general application, job alert, or newsletter signup is not a job
 * application: matched case-insensitively on the page headings and button text (never body text, so a footer link does not park a real form). Pure, total.
 * @param {{ headings?: unknown, buttons?: unknown }} state
 */
export function isTalentCommunityPage(state) {
  if (!state || typeof state !== 'object') return false;
  /** @type {string[]} */
  const parts = [];
  for (const h of Array.isArray(state.headings) ? state.headings : []) parts.push(typeof h === 'string' ? h : String(/** @type {any} */ (h)?.text ?? ''));
  for (const b of Array.isArray(state.buttons) ? state.buttons : []) {
    if (typeof b === 'string') parts.push(b);
    else if (b && typeof b === 'object') parts.push(String(/** @type {any} */ (b).text ?? ''), String(/** @type {any} */ (b).name ?? ''));
  }
  return TALENT_COMMUNITY_RE.test(parts.join(' | '));
}

/**
 * Pick THE application form among the visible forms. Pure and total.
 * Each form: { id, text, hasFile } (text = its visible text, hasFile = it contains a file input).
 *   1. forms with a file input whose text mentions a resume: exactly one wins;
 *   2. else forms whose labels match name AND email, or resume: exactly one wins;
 * None or a tie parks (a newsletter box beside the real form has no resume field and never ties).
 * @param {Array<{ id?: string|null, text: string, hasFile: boolean }>} forms
 * @returns {{ ok: true, form: { id?: string|null, text: string, hasFile: boolean }, index: number } | { ok: false, reason: 'no_form'|'ambiguous_form' }}
 */
export function selectApplicationForm(forms) {
  const list = Array.isArray(forms) ? forms : [];
  const strong = list.map((f, i) => ({ f, i })).filter(({ f }) => f.hasFile && RESUME_LABEL_RE.test(f.text));
  const weak = list.map((f, i) => ({ f, i })).filter(({ f }) => (NAME_LABEL_RE.test(f.text) && EMAIL_LABEL_RE.test(f.text)) || RESUME_LABEL_RE.test(f.text) || f.hasFile);
  const pool = strong.length > 0 ? strong : weak;
  if (pool.length === 0) return { ok: false, reason: 'no_form' };
  if (pool.length > 1) return { ok: false, reason: 'ambiguous_form' };
  return { ok: true, form: pool[0].f, index: pool[0].i };
}

/**
 * @param {any} ctx
 * @param {string} kind
 * @param {string} label
 * @param {Record<string, unknown>} [extra]
 */
function park(ctx, kind, label, extra = {}) {
  return { outcome: /** @type {const} */ ('needs_human'), pendingQuestion: { kind, label, page_url: ctx.applyUrl ?? null, ...extra } };
}

/**
 * The landing checks (steps 1-2): captcha and verification wall, URL gate, known-ATS reroute, other tabs,
 * login, already applied, existing application, and (only when no page classifier is injected) the talent
 * community hint park. Run on the first landing and again after every page-step click.
 * @param {import('../apply-capability.js').ApplyCapability} cap
 * @param {any} ctx
 * @returns {Promise<{ outcome: 'needs_human', pendingQuestion: any } | { state: any, landedHost: string|null }>}
 */
async function landingChecks(cap, ctx) {
  /** Read the landed page; a verification wall pops and waits through the shared coordinator (one retry). */
  const read = async () => {
    // A consent overlay never decides the outcome: dismiss it before every read (never throws, always logs).
    await runConsentDismiss(cap, { at: 'company_site_read', log: ctx.log, waitMs: 0 });
    return /** @type {any} */ (await cap.pageState());
  };
  let state = await read();
  const captchaHit = await detectCaptcha(cap, { sleep: ctx.sleep });
  if (captchaHit) {
    const outcome = ctx.verify ? await ctx.verify.onBlocked('company_site', { url: state.url, reason: 'captcha', cap }) : 'deferred';
    if (outcome !== 'cleared') return /** @type {any} */ (await captchaPark(cap, ctx));
    state = await read();
  }

  // 1. Re-gate the landed URL: a known ATS or a deny host is not a company_site form.
  const gate = gateApplyUrl(state.url, { allowChase: false });
  if (gate.verdict !== 'target') {
    return park(ctx, 'unrecognized_page', 'The application link led to a page that is not a fillable employer form; apply by hand.', { assisted_reason: gate.verdict === 'unresolved' ? gate.reason : 'unresolved' });
  }
  if (gate.ats !== 'company_site') {
    if (typeof ctx.reroute === 'function') {
      const r = await ctx.reroute({ url: state.url, ats: gate.ats });
      if (r && r.outcome === 'rerouted') return park(ctx, 'unrecognized_page', 'This application was rerouted to its ATS; the new run starts from there.', { assisted_reason: 'rerouted', ats: gate.ats });
    }
    return park(ctx, 'unrecognized_page', `The careers site led to a ${gate.ats} application; it needs the ${gate.ats} flow.`, { assisted_reason: 'known_ats', ats: gate.ats });
  }
  let landedHost;
  try { landedHost = new URL(state.url).hostname.toLowerCase(); } catch { landedHost = null; }
  // Another tab (a known ATS opened in a new tab, say) is never filled: the worker's one-tab check also parks.
  if (typeof ctx.otherTabUrls === 'function') {
    const others = await ctx.otherTabUrls();
    for (const u of Array.isArray(others) ? others : []) {
      const g = gateApplyUrl(u, { allowChase: false });
      if (g.verdict === 'target' && g.ats !== 'company_site') return park(ctx, 'unrecognized_page', `The careers site opened a ${g.ats} application in a new tab; apply by hand or reroute.`, { assisted_reason: 'known_ats_new_tab', ats: g.ats });
    }
  }

  // 2. Login wall, already applied, existing application: park before any field is touched.
  const landing = classifyLanding(state);
  if (landing.kind === 'login') return park(ctx, 'unrecognized_page', 'The careers site wants a sign-in or single sign-on first; no account is created or used here. Apply by hand.', { assisted_reason: 'login_wall' });
  if (landing.kind === 'applied') return park(ctx, 'unrecognized_page', 'The page says the application was already sent; nothing is filled.', { assisted_reason: 'already_applied' });
  if (typeof ctx.otherApplicationUrls === 'function') {
    const key = normalizeTargetKey(state.url);
    const keys = new Set((await ctx.otherApplicationUrls()).map((u) => normalizeTargetKey(u)).filter((k) => k !== null));
    if (key && keys.has(key)) return park(ctx, 'unrecognized_page', 'Another application already targets this same careers page; nothing is filled.', { assisted_reason: 'existing_application' });
  }

  // With a page classifier the hint goes to the model (a nav button or header must not park a page that also
  // has an Apply control); without one this is today's scripted park.
  if (typeof ctx.classifyPage !== 'function' && isTalentCommunityPage(state)) return park(ctx, 'unrecognized_page', TALENT_LABEL, { assisted_reason: 'talent_community' });
  return { state, landedHost: landedHost ?? null };
}

export const BLANK_WAIT_MS = 20000;
const BLANK_POLL_MS = 1000;

/** A page with no title, no visible text and no controls: still loading (a loaded PC is slow), not yet a page to classify. @param {any} state @param {{ controls?: any[] }} listed */
export function isBlankPage(state, listed) {
  return !String(state?.title ?? '').trim() && !String(state?.text ?? '').trim() && (listed?.controls ?? []).length === 0;
}

/**
 * Before a blank page is classified (the model would call it `other`), wait up to BLANK_WAIT_MS for content,
 * re-reading the page state and controls once a poll. Returns the last read; still blank means it really is.
 * @param {any} cap @param {any} ctx @param {any} state @param {{ nonce: string, controls: any[] }} listed
 * @returns {Promise<{ state: any, listed: any }>}
 */
export async function waitForContent(cap, ctx, state, listed) {
  if (!isBlankPage(state, listed)) return { state, listed };
  const sleep = typeof ctx.sleep === 'function' ? ctx.sleep : (/** @type {number} */ ms) => new Promise((r) => { setTimeout(r, ms); });
  const budget = Number.isFinite(ctx.blankWaitMs) ? Number(ctx.blankWaitMs) : BLANK_WAIT_MS;
  let cur = { state, listed };
  for (let waited = 0; waited < budget; waited += BLANK_POLL_MS) {
    if (cap.signal && cap.signal.aborted) break;
    await sleep(BLANK_POLL_MS);
    try {
      const s = /** @type {any} */ (await cap.pageState());
      const l = await cap.listControls();
      cur = { state: s, listed: l };
      if (!isBlankPage(s, l)) break;
    } catch (err) {
      if (cap.signal && cap.signal.aborted) throw err;
      break;
    }
  }
  if (typeof ctx.log === 'function') ctx.log({ evt: 'blank_wait', application_id: cap.applicationId, still_blank: isBlankPage(cur.state, cur.listed) });
  return cur;
}

/** The classifier input, one shape for the no-form step and the talent-community check. */
function pageInput(/** @type {any} */ state, /** @type {any} */ landedHost, /** @type {any[]} */ controls, /** @type {any} */ ctx) {
  return {
    title: String(state.title ?? ''),
    host: landedHost,
    text: String(state.text ?? '').slice(0, PAGE_TEXT_LIMIT),
    controls: controls.map((c) => ({ idx: c.idx, role: c.role, name: c.name, host: c.host })),
    listing: ctx.listing ?? { title: null, company: null },
    talentHint: isTalentCommunityPage(state),
  };
}

const TALENT_LABEL ='This is a talent community, general application, job alert, or newsletter signup, not a job application; nothing is filled.';

/**
 * Step 3: the one application form.
 * @param {import('../apply-capability.js').ApplyCapability} cap
 */
async function pickForm(cap) {
  const formEls = /** @type {any[]} */ (await cap.waitFor('form', { all: true, state: 'visible', timeoutMs: 15000, visibleOnly: true }));
  const fileFormEls = /** @type {any[]} */ (await cap.waitFor(COMPANY_SITE_FORM_SELECTOR, { all: true, state: 'visible', timeoutMs: 1000, visibleOnly: true }));
  const fileTexts = new Set((fileFormEls || []).map((f) => `${f.id || ''}|${f.text}`));
  const forms = (formEls || []).map((f) => ({ id: f.id || null, text: String(f.text || ''), hasFile: fileTexts.has(`${f.id || ''}|${f.text}`) }));
  return { picked: selectApplicationForm(forms), fileFormEls };
}

/**
 * H4 "apply" gate: true when the picked form's id, the page URL path, or the snapshot's first form action contains
 * "apply" (case-insensitive). A weak signal, not proof of an application. Never throws.
 * @param {any} cap @param {{ url?: unknown }} state @param {{ id?: string|null }} form
 */
async function applyGate(cap, state, form) {
  const has = (/** @type {unknown} */ s) => /apply/i.test(String(s ?? ''));
  let path = '';
  try { path = new URL(String(state.url)).pathname; } catch { path = ''; }
  if (has(form.id) || has(path)) return true;
  try {
    const snap = await cap.accountFormState();
    return has(snap?.forms?.[0]?.action);
  } catch {
    return false;
  }
}

/**
 * @param {import('../apply-capability.js').ApplyCapability} cap0
 * @param {any} ctx
 * @returns {Promise<{ outcome: 'ok', landedUrl: string, landedText: string } | { outcome: 'needs_human', pendingQuestion: any }>}
 */
async function prepare(cap0, ctx) {
  /** @type {Array<{ step: number, class: string, idx: number|null, reason: string, control?: string }>} */
  const trail = [];
  const st = { stage: 'classify' };
  try {
    return await pageStepLoop(cap0, ctx, trail, st);
  } catch (err) {
    // One invariant: no non-abort error in the page step fails the application; it parks with the trail and the stage.
    if (cap0.signal && cap0.signal.aborted) throw err;
    return park(ctx, 'unrecognized_page', `The page step failed (${st.stage}); apply by hand.`, { assisted_reason: `${st.stage}_failed`, ...(trail.length ? { page_steps: trail } : {}) });
  }
}

/** How long a click waits for a file chooser to open before it counts as none. */
const FILE_CHOOSER_MS = 1500;

/** URL key: the URL without its #fragment, or the raw string when it does not parse. Exact comparison, no case folding. */
function urlKey(/** @type {unknown} */ u) {
  const raw = String(u ?? '');
  try { const x = new URL(raw); x.hash = ''; return x.href; } catch { return raw; }
}
/** Lowercased hostname of a URL, or '' when it does not parse. */
function hostOf(/** @type {unknown} */ u) {
  try { return new URL(String(u ?? '')).hostname.toLowerCase(); } catch { return ''; }
}
/** S4: the one ATS page host suffix whose sign-in redirect lands on a fixed identity host (UKG Pro Recruiting). Exact suffix and exact host, no substring. */
export const SIGN_IN_IDENTITY_HOSTS = Object.freeze({ 'rec.pro.ukg.net': 'signin-us.ukg.net' });
/** S1 host equality after the Sign in click, plus the S4 map. @param {unknown} beforeUrl @param {unknown} afterUrl */
export function sameSiteAfterSignIn(beforeUrl, afterUrl) {
  const b = hostOf(beforeUrl);
  const a = hostOf(afterUrl);
  if (!b || !a) return false;
  if (a === b) return true;
  return Object.entries(SIGN_IN_IDENTITY_HOSTS).some(([suffix, idHost]) => hostIs(b, suffix) && a === idHost);
}
/**
 * Page chrome that is never an Apply or sign-in path: a link or button whose whole label is Close, or whose label
 * names privacy, cookies, terms, accessibility or consent preferences. Set aside for the S1 count on any host.
 * @param {any} c
 */
function isPageChrome(c) {
  if (!c || (c.role !== 'link' && c.role !== 'button')) return false;
  const n = String(c.name ?? '').trim();
  return /^(?:close|×|x)$/i.test(n) || /\b(?:privacy|cookies?|terms(?: of (?:service|use))?|terms and conditions|accessibility|(?:manage|your) (?:your )?preferences)\b/i.test(n);
}
/**
 * S1: the one control that is a bare "Sign in" / "Log in" (whole label, case-insensitive), or null. Same-host links
 * (site navigation) are set aside; any other control, or a second candidate, or a candidate on another host, gives null.
 * A button has no href, so its host is '' and counts as the page's own.
 * @param {Array<{ idx: number, role: string, name: string, host: string, labels?: string[] }>} controls @param {unknown} pageUrl
 */
export function soleSignInControl(controls, pageUrl) {
  const ph = hostOf(pageUrl);
  if (!ph || !Array.isArray(controls)) return null;
  const isSignIn = (/** @type {any} */ c) => /^(?:sign in|log in)$/i.test(String(c?.name ?? '').trim());
  const rest = controls.filter((c) => isSignIn(c) || !((c.role === 'link' && c.host === ph) || isPageChrome(c)));
  if (rest.length !== 1) return null;
  const c = rest[0];
  if (!isSignIn(c) || (c.labels ?? []).some((l) => !/^(?:sign in|log in)$/i.test(String(l).trim()))) return null;
  if (c.host !== '' && c.host !== ph && !sameSiteAfterSignIn(pageUrl, `https://${c.host}/`)) return null;
  return c;
}
/** A chooser button whose whole label is a CV or resume upload; never the LinkedIn option. @param {any} c */
function isCvChooserControl(c) {
  const ok = (/** @type {unknown} */ t) => /^(?:apply with (?:cv|resume)|upload (?:cv|resume))$/i.test(String(t ?? '').trim());
  return !!c && c.role === 'button' && ok(c.name) && (c.labels ?? []).every(ok);
}
/** Control key: role|name|host, compared with exact ===. */
function controlKey(/** @type {any} */ c) { return `${c.role}|${c.name}|${c.host}`; }
/** Field key: tag|type|name|label, compared with exact ===. */
function fieldKey(/** @type {any} */ f) { return `${f.tag}|${f.type}|${f.name}|${f.label}`; }
/** @returns {Set<string>} keys of the visible fields */
function visibleFieldKeys(/** @type {any} */ state, /** @type {boolean} */ formOnly) {
  const out = new Set();
  for (const f of Array.isArray(state && state.fields) ? state.fields : []) {
    if (f && f.visible === true && (!formOnly || f.inForm === true)) out.add(fieldKey(f));
  }
  return out;
}

/**
 * @param {import('../apply-capability.js').ApplyCapability} cap0
 * @param {any} ctx
 * @param {Array<{ step: number, class: string, idx: number|null, reason: string, control?: string, outcome?: string }>} trail
 * @param {{ stage: string }} st the stage the loop is in, read by prepare's catch
 * @returns {Promise<{ outcome: 'ok', landedUrl: string, landedText: string } | { outcome: 'needs_human', pendingQuestion: any }>}
 */
async function pageStepLoop(cap0, ctx, trail, st) {
  let cap = cap0;
  let clicks = 0;
  /** Set when the last click revealed fields in place or opened a file chooser: the next pick decides, never the model. */
  let revealed = false;
  /** (URL key, control key) pairs already clicked: the same control is never clicked twice on the same page. */
  const clicked = new Set();
  /** Host of the page the last Apply click was made on ('' before any click); an identifier form revealed on another host is never accepted. */
  let preClickHost = '';
  /** S2: gate and ids for an identifier form revealed after an Apply click: apply signal, same host as before the click. @param {any} state */
  const revealedIdentifierExtra = async (state) => {
    try {
      let host = '';
      try { host = new URL(String(state.url)).hostname.toLowerCase(); } catch { host = ''; }
      if (!preClickHost || host !== preClickHost) return { gate: false };
      const gate = await applyGate(cap, state, { id: null });
      const els = /** @type {any[]} */ (await cap.waitFor('form', { all: true, state: 'visible', timeoutMs: 1000, visibleOnly: true }));
      const formId = (els || []).map((f) => String(f.id || '')).join(' ');
      return { gate, formId };
    } catch {
      return { gate: false };
    }
  };
  /** PR C2: one scripted account attempt per run (a second entry parks account_loop). */
  const acct = { used: false };
  /** One CV chooser click per run. */
  const cvChooser = { used: false };
  /** Run the account step at a park point: null = park as today, 'continue' = re-read the page, else the park. @param {'login_wall'|'revealed_no_form'|'account_wall'|'apply_form_no_file'} source @param {{ gate?: boolean, formId?: string|null }} [extra] */
  const tryAccount = async (source, extra = {}) => {
    st.stage = 'account';
    const r = await accountStep(cap, ctx, { source, acct, skipHost: isIdentityProviderHost, ...extra });
    if (r === null) return null;
    return r.outcome === 'continue' ? 'continue' : r;
  };
  for (;;) {
    st.stage = 'classify';
    const lc = await landingChecks(cap, ctx);
    if ('outcome' in lc) {
      // A login wall is the first account park point: the scripted account step may sign in or create the account.
      if (lc.pendingQuestion && lc.pendingQuestion.assisted_reason === 'login_wall') {
        const a = await tryAccount('login_wall');
        if (a === 'continue') continue;
        if (a) return a;
      }
      return lc;
    }
    const { state, landedHost } = lc;
    // A "How would you like to apply?" chooser: one CV/resume upload button, no visible required input. One click per run,
    // with the file chooser armed and satisfied by the linked resume; then the loop re-reads the page.
    if (!cvChooser.used && typeof ctx.resumePathFor === 'function' && typeof cap.listControls === 'function'
      && !(Array.isArray(state.fields) && state.fields.some((/** @type {any} */ f) => f && f.visible === true && f.required === true))) {
      const lcc = await cap.listControls();
      const hits = lcc.controls.filter((c) => isCvChooserControl(c));
      if (hits.length === 1 && lcc.controls.every((c) => c === hits[0] || !isCvChooserControl(c))) {
        const cvc = hits[0];
        const resumeRel = await ctx.resumePathFor();
        if (resumeRel && !refuseControl([cvc.name, ...(cvc.labels ?? [])])) {
          st.stage = 'outcome';
          const cb = /** @type {any} */ (await cap.pageState());
          const cvKey = `${urlKey(cb.url)}
${controlKey(cvc)}`;
          if (!clicked.has(cvKey)) {
            clicked.add(cvKey);
            cvChooser.used = true;
            st.stage = 'click';
            const cr = await cap.clickSingle(`[data-jobsearch-ctl="${lcc.nonce}:${cvc.idx}"]`, { fileChooserMs: FILE_CHOOSER_MS, fileChooserRelPath: resumeRel });
            if (!cr.clicked) return park(ctx, 'unrecognized_page', 'The CV upload control could not be clicked; apply by hand.', { assisted_reason: 'no_form', ...(trail.length ? { page_steps: trail } : {}) });
            clicks += 1;
            if (cr.fileChooser !== true || cr.fileSet !== true) return park(ctx, 'unrecognized_page', 'The CV upload control opened no file picker the resume could be given to; apply by hand.', { assisted_reason: 'cv_chooser_no_picker', ...(trail.length ? { page_steps: trail } : {}) });
            st.stage = 'settle';
            if (typeof cap.settle === 'function') await cap.settle(5000);
            continue;
          }
        }
      }
    }
    const { picked, fileFormEls } = await pickForm(cap);
    if (picked.ok) {
      // With a classifier the talent-community regex no longer parks by itself: a page that has a real form and
      // matches it asks the model once with the same input. Only talent_community parks; any other class fills.
      // No classifier, or a classifier error, keeps today's park.
      if (isTalentCommunityPage(state)) {
        if (typeof ctx.classifyPage !== 'function') return park(ctx, 'unrecognized_page', TALENT_LABEL, { assisted_reason: 'talent_community', ...(trail.length ? { page_steps: trail } : {}) });
        try {
          const listedTc = await cap.listControls();
          const tc = validatePageClass(await ctx.classifyPage(pageInput(state, landedHost, listedTc.controls, ctx)), listedTc.controls);
          trail.push({ step: trail.length + 1, class: tc.class, idx: tc.idx, reason: tc.reason });
          if (tc.class === 'talent_community') return park(ctx, 'unrecognized_page', TALENT_LABEL, { assisted_reason: 'talent_community', page_class: tc.class, model_reason: tc.reason, page_steps: trail });
        } catch (err) {
          if (cap.signal && cap.signal.aborted) throw err;
          return park(ctx, 'unrecognized_page', TALENT_LABEL, { assisted_reason: 'talent_community', ...(trail.length ? { page_steps: trail } : {}) });
        }
      }
      // The profile scope is "the form with a file input"; a chosen form without one has no resume upload to verify.
      if (!picked.form.hasFile || fileFormEls.length !== 1) {
        // H4: an email-first apply form with no file input at all may be an account step (identifier, sign in, create, code).
        // Weak "apply" gate (form id, URL path, or the form's action); one account attempt per run, else park as today.
        if (!picked.form.hasFile && fileFormEls.length === 0 && !acct.used && typeof ctx.credentialsFor === 'function') {
          const a = await tryAccount('apply_form_no_file', { gate: await applyGate(cap, state, picked.form), formId: picked.form.id ?? null });
          if (a === 'continue') continue;
          if (a) return a;
        }
        return park(ctx, 'unrecognized_page', 'The application form has no single resume upload control; apply by hand.', { assisted_reason: 'no_resume_upload', ...(trail.length ? { page_steps: trail } : {}) });
      }
      if (landedHost && typeof ctx.rescope === 'function') ctx.rescope(landedHost);
      return { outcome: 'ok', landedUrl: state.url, landedText: String(state.text ?? '') };
    }
    const trailExtra = trail.length ? { page_steps: trail } : {};
    // The last click revealed fields in place (or opened a file chooser) and the pick still finds no application form:
    // park. No further model call and no further click.
    if (revealed) {
      // The second account park point: revealed fields that are an account form (sign in, create, or a code).
      const a = await tryAccount('revealed_no_form', await revealedIdentifierExtra(state));
      if (a === 'continue') continue;
      if (a) return a;
      return park(ctx, 'unrecognized_page', 'The Apply control revealed fields in place, but they are not an application form this flow can fill; apply by hand.', { assisted_reason: 'revealed_no_form', pick_reason: picked.reason, ...trailExtra });
    }
    // Today's park: the pick found no form (or a tie) and the model cannot help.
    const plain = () => (picked.reason === 'no_form' && isTalentCommunityPage(state)
      ? park(ctx, 'unrecognized_page', TALENT_LABEL, { assisted_reason: 'talent_community', ...trailExtra })
      : park(ctx, 'unrecognized_page', picked.reason === 'no_form' ? 'No application form was found on the page; apply by hand.' : 'More than one form could be the application; apply by hand.', { assisted_reason: picked.reason, ...trailExtra }));
    if (picked.reason !== 'no_form' || typeof ctx.classifyPage !== 'function') return plain();
    if (clicks >= MAX_PAGE_STEPS) return park(ctx, 'unrecognized_page', `No application form was found after ${MAX_PAGE_STEPS} page steps; apply by hand.`, { assisted_reason: 'no_form', ...trailExtra });

    /** @type {{ nonce: string, controls: Array<{ idx: number, role: string, name: string, host: string, labels?: string[] }> }} */
    let listed;
    /** @type {{ class: string, idx: number|null, reason: string }} */
    let cls;
    try {
      listed = await cap.listControls();
      const waited = await waitForContent(cap, ctx, state, listed);
      listed = waited.listed;
      cls = validatePageClass(await ctx.classifyPage(pageInput(waited.state, landedHost, listed.controls, ctx)), listed.controls);
    } catch (err) {
      if (cap.signal && cap.signal.aborted) throw err;
      return plain();
    }
    trail.push({ step: trail.length + 1, class: cls.class, idx: cls.idx, reason: cls.reason });
    if (typeof ctx.log === 'function') ctx.log({ evt: 'page_step', application_id: cap.applicationId, step: trail.length, class: cls.class, idx: cls.idx, controls: listed.controls.length, reason: cls.reason });
    const modelNote = { page_class: cls.class, model_reason: cls.reason, page_steps: trail };

    if (cls.class === 'closed_posting') {
      const agree = scriptedClosedAgrees({ text: state.text, controls: listed.controls });
      return agree
        ? { outcome: 'needs_human', pendingQuestion: { kind: 'posting_closed', label: 'The posting is closed (the page says so and offers no way to apply). The application was withdrawn and the listing marked dead.', page_url: ctx.applyUrl ?? null, assisted_reason: 'closed_posting', listing_dead: true, ...modelNote } }
        : park(ctx, 'unrecognized_page', cls.reason || 'The model read the page as closed; the page text or an Apply control does not confirm it.', { assisted_reason: 'job_closed_unconfirmed', ...modelNote });
    }
    if (cls.class === 'account_wall') {
      // The third account park point (B11): branch BEFORE the generic park; no account context parks as today.
      const a = await tryAccount('account_wall');
      if (a === 'continue') continue;
      if (a) return a;
    }
    if (cls.class === 'other' && !acct.used && typeof ctx.credentialsFor === 'function') {
      // S1: a page that is only a sign-in entry point. One re-classify after the page settles, then one narrow route.
      st.stage = 'settle';
      if (typeof cap.settle === 'function') await cap.settle(5000);
      let again = null;
      try {
        const st2 = /** @type {any} */ (await cap.pageState());
        const l1 = await cap.listControls();
        const w2 = await waitForContent(cap, ctx, st2, l1);
        const l2 = w2.listed;
        const c2 = validatePageClass(await ctx.classifyPage(pageInput(w2.state, landedHost, l2.controls, ctx)), l2.controls);
        again = { state: w2.state, listed: l2, cls: c2 };
      } catch (err) {
        if (cap.signal && cap.signal.aborted) throw err;
      }
      if (again && again.cls.class === 'other') {
        const sole = soleSignInControl(again.listed.controls, again.state.url);
        if (sole && !refuseControl([sole.name, ...(sole.labels ?? [])])) {
          st.stage = 'outcome';
          const b2 = /** @type {any} */ (await cap.pageState());
          const key2 = `${urlKey(b2.url)}\n${controlKey(sole)}`;
          if (!clicked.has(key2)) {
            clicked.add(key2);
            st.stage = 'click';
            const r2 = await cap.clickSingle(`[data-jobsearch-ctl="${again.listed.nonce}:${sole.idx}"]`, { fileChooserMs: FILE_CHOOSER_MS });
            if (r2.clicked) {
              clicks += 1;
              if (typeof cap.settle === 'function') await cap.settle(5000);
              const after2 = /** @type {any} */ (await cap.pageState());
              if (sameSiteAfterSignIn(b2.url, after2.url)) {
                const a = await tryAccount('login_wall');
                if (a === 'continue') continue;
                if (a) return a;
              }
            }
          }
        }
      }
    }
    if (cls.class !== 'job_page_with_apply') {
      return park(ctx, 'unrecognized_page', `The page was classified ${cls.class}: ${cls.reason || 'no reason given'}. Nothing is filled; apply by hand.`, { assisted_reason: cls.class, ...modelNote });
    }

    const control = listed.controls.find((c) => c.idx === cls.idx);
    if (!control) return park(ctx, 'unrecognized_page', 'The Apply control could not be found again; apply by hand.', { assisted_reason: 'no_form', ...modelNote });
    trail[trail.length - 1].control = control.name;
    if (refuseControl([control.name, ...(control.labels ?? [])])) {
      return park(ctx, 'unrecognized_page', `The control "${String(control.name).slice(0, 80)}" looks like a submit control; it was not clicked. Apply by hand.`, { assisted_reason: 'click_refused', ...modelNote });
    }
    // The baseline: re-read the page just before the click (a failed read parks outcome_failed, see prepare).
    st.stage = 'outcome';
    const before = /** @type {any} */ (await cap.pageState());
    const beforeUrl = urlKey(before.url);
    const clickKey = `${beforeUrl}\n${controlKey(control)}`;
    if (clicked.has(clickKey)) {
      return park(ctx, 'unrecognized_page', 'The same control was already clicked on this page and nothing came of it; apply by hand.', { assisted_reason: 'repeat_click', ...modelNote });
    }
    clicked.add(clickKey);
    try { preClickHost = new URL(String(before.url)).hostname.toLowerCase(); } catch { preClickHost = ''; }
    st.stage = 'click';
    const r = await cap.clickSingle(`[data-jobsearch-ctl="${listed.nonce}:${control.idx}"]`, { fileChooserMs: FILE_CHOOSER_MS });
    if (!r.clicked) return park(ctx, 'unrecognized_page', 'The Apply control could not be clicked; apply by hand.', { assisted_reason: 'no_form', ...modelNote });
    clicks += 1;
    st.stage = 'settle';
    if (typeof cap.settle === 'function') await cap.settle(5000);
    st.stage = 'popup';
    let popped = false;
    if (typeof ctx.takePopup === 'function') {
      const pop = await ctx.takePopup();
      if (pop && pop.park) return park(ctx, 'unrecognized_page', 'The Apply control opened a new tab that is not an allowed employer page; apply by hand.', { assisted_reason: 'popup_not_allowed', ...modelNote });
      if (pop && pop.cap) {
        cap = pop.cap;
        popped = true;
        if (typeof cap.settle === 'function') await cap.settle(5000);
      }
    }
    // What the click did; the first match wins: popup, filechooser, url_changed, new_visible_fields, none.
    st.stage = 'outcome';
    let outcome = 'none';
    let n = 0;
    if (popped) outcome = 'popup';
    else if (r.fileChooser === true) outcome = 'filechooser';
    else {
      const after = /** @type {any} */ (await cap.pageState());
      if (urlKey(after.url) !== beforeUrl) outcome = 'url_changed';
      else {
        const base = visibleFieldKeys(before, false);
        for (const k of visibleFieldKeys(after, true)) if (!base.has(k)) n += 1;
        if (n > 0) outcome = 'new_visible_fields';
      }
    }
    revealed = outcome === 'filechooser' || outcome === 'new_visible_fields';
    trail[trail.length - 1].outcome = outcome;
    if (typeof ctx.log === 'function') ctx.log({ evt: 'page_step_click', application_id: cap.applicationId, step: trail.length, control: String(control.name).slice(0, 80), outcome, n });
  }
}

export const companySite = {
  ats: 'company_site',
  requires: [],
  classifyOnly: false,
  /** src/apply/worker.js routes every company_site application through the assisted handoff (prepare + model). */
  assisted: true,
  uploadHosts: [],
  prepare,
  /**
   * The unattended entry point: unreachable (the worker dispatches on `assisted`), touches nothing, parks.
   * @param {unknown} _cap
   * @param {{ applyUrl?: string|null }} ctx
   */
  async run(_cap, ctx) {
    return {
      outcome: 'needs_human',
      pendingQuestion: { kind: 'assisted_stopped', label: 'Company-site applications run only through the assisted flow (Damian submits).', page_url: ctx && ctx.applyUrl ? ctx.applyUrl : null },
    };
  },
};
