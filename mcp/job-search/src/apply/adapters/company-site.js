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
 * It re-scopes the tab's route policy to the landed host (ctx.rescope) once the landing passes the gate.
 */
import { gateApplyUrl } from '../apply-target.js';
import { normalizeTargetKey } from '../../core/ready-link.js';
import { detectCaptcha, captchaPark } from '../captcha.js';
import { COMPANY_SITE_FORM_SELECTOR } from '../assisted/profiles/company-site.js';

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
 * @param {{ url: string, text: string, fields: Array<{ type?: string, visible?: boolean }> }} state
 * @returns {{ kind: 'login'|'applied'|'form_candidate' }}
 */
export function classifyLanding(state) {
  let host = '';
  try { host = new URL(state.url).hostname.toLowerCase(); } catch { /* unparseable stays a candidate; the URL gate parks it first */ }
  if (host && isIdentityProviderHost(host)) return { kind: 'login' };
  const text = String(state.text || '');
  if (APPLIED_TEXT_RE.test(text)) return { kind: 'applied' };
  const hasPassword = (state.fields || []).some((f) => f && f.type === 'password' && f.visible !== false);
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
 * @param {import('../apply-capability.js').ApplyCapability} cap
 * @param {any} ctx
 * @returns {Promise<{ outcome: 'ok', landedUrl: string } | { outcome: 'needs_human', pendingQuestion: any }>}
 */
async function prepare(cap, ctx) {
  /** Read the landed page; a verification wall pops and waits through the shared coordinator (one retry). */
  const read = async () => /** @type {any} */ (await cap.pageState());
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

  if (isTalentCommunityPage(state)) return park(ctx, 'unrecognized_page', 'This is a talent community, general application, job alert, or newsletter signup, not a job application; nothing is filled.', { assisted_reason: 'talent_community' });

  // 3. The one application form.
  const formEls = /** @type {any[]} */ (await cap.waitFor('form', { all: true, state: 'visible', timeoutMs: 15000 }));
  const fileFormEls = /** @type {any[]} */ (await cap.waitFor(COMPANY_SITE_FORM_SELECTOR, { all: true, state: 'visible', timeoutMs: 1000 }));
  const fileTexts = new Set((fileFormEls || []).map((f) => `${f.id || ''}|${f.text}`));
  const forms = (formEls || []).map((f) => ({ id: f.id || null, text: String(f.text || ''), hasFile: fileTexts.has(`${f.id || ''}|${f.text}`) }));
  const picked = selectApplicationForm(forms);
  if (!picked.ok) return park(ctx, 'unrecognized_page', picked.reason === 'no_form' ? 'No application form was found on the page; apply by hand.' : 'More than one form could be the application; apply by hand.', { assisted_reason: picked.reason });
  // The profile scope is "the form with a file input"; a chosen form without one has no resume upload to verify.
  if (!picked.form.hasFile || fileFormEls.length !== 1) return park(ctx, 'unrecognized_page', 'The application form has no single resume upload control; apply by hand.', { assisted_reason: 'no_resume_upload' });

  if (landedHost && typeof ctx.rescope === 'function') ctx.rescope(landedHost);
  return { outcome: 'ok', landedUrl: state.url };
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
