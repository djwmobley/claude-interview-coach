// @ts-check
/**
 * Assisted apply: server-side answer resolution (spec G6; v1 clause 4: contact labels come from the
 * profile). The model passes a field REF only; this module decides the value from the application's own
 * one-time answers, its resolved salary floor, the profile's contact-label map, the answer bank, and facts
 * derived from the owner's data files. The model never supplies a value.
 *
 * The resolver is TOTAL: only a positive fill returns 'fill'; everything else parks (or, for an optional
 * field with no data, stays blank). Tiers, first match wins:
 *   0. "Follow <company>" (any label starting with "follow") -> 'leave'; empty question, an unfillable kind
 *      -> park.
 *   1. one_time: an answer a human posted for THIS application and this exact label.
 *   2. salary_floor: a compensation-shaped label parks, EXCEPT a plain base-annual text field
 *      (classifyCompensationLabel with the application's resolved floor) which fills the floor. Current
 *      salary, hourly, bonus/equity and range forms park.
 *   3. contact: ctx.contactLabels exact own-key match (email falls back to the account email).
 *   4. bank: learned or alias label (polarity applied), then the hard-coded synonym table.
 *   5. derived: facts computed from the data files ("previously worked for <this company>" -> No when the
 *      owner's employer files never name it).
 * A SENSITIVE label (SENSITIVE_LABEL_RE or ctx.sensitiveRe) or a CONSENT label (CONSENT_LABEL_RE or
 * ctx.consentRe) accepts only learned, alias, one_time and (pay labels) salary_floor; a synonym fills
 * non-sensitive labels only and derived never serves a sensitive label. A consent label fills only from the
 * learned or alias tier (one_time too), never from a synonym.
 * For select/radio, answers.js's shared matchCandidates places the value (exactly one option, else park).
 */
import {
  normalizeText, normalizeLabel, matchCandidates, answerCandidates, classifyCompensationLabel, SALARY_LABEL_RE, HOURLY_RE, SYNONYM_TABLE,
} from '../answers.js';
import { SENSITIVE_LABEL_RE, CONSENT_LABEL_RE } from '../submit-gate.js';

const FIELD_KINDS = Object.freeze(['text', 'textarea', 'select', 'radio', 'checkbox']);

/** A salary question about the PAST or CURRENT pay is never a base-annual expectation. */
const CURRENT_COMP_RE = /\b(?:current|present|previous|prior|last|existing)\b.{0,25}\b(?:salary|pay|compensation|wage|wages|earnings|rate)\b/i;
/** "have you previously worked for <X>" (X is captured to the end of the label). */
const PREVIOUSLY_WORKED_RE = /\bpreviously\s+(?:worked|been\s+employed)\s+(?:for|at|by|with)\s+(.+?)[\s?.!:*]*$/i;
const LEGAL_SUFFIXES = Object.freeze(['incorporated', 'inc', 'llc', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company', 'plc', 'gmbh', 'lp', 'llp', 'sa', 'ag', 'nv', 'bv']);

/**
 * The ONE company-name normalizer (every company comparison goes through it): NFKC, normalizeText, every
 * non-alphanumeric run to a space, trailing legal suffixes stripped.
 * @param {unknown} s
 * @returns {string}
 */
export function normalizeCompany(s) {
  if (typeof s !== 'string') return '';
  const words = normalizeText(s.normalize('NFKC')).replace(/&/g, ' and ').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean);
  while (words.length > 1 && LEGAL_SUFFIXES.includes(words[words.length - 1])) words.pop();
  return words.join(' ');
}

/**
 * Strip CR/LF (spec G4) so no value can ever carry a line break into a single-line field (a newline in a
 * text field is the closest a value setter gets to an Enter key).
 * @param {unknown} v
 * @returns {string}
 */
export function sanitizeValue(v) {
  return String(v ?? '').replace(/\r\n|\r|\n/g, ' ');
}

/**
 * @typedef {'one_time'|'salary_floor'|'contact'|'learned'|'alias'|'synonym'|'derived'} AnswerSource
 * @typedef {{ action: 'fill', value: string|boolean, bankKey: string, source: AnswerSource, fallbackRank?: number }
 *   | { action: 'park', reason: string, bankKey: string|null }
 *   | { action: 'skip_optional', reason: string }
 *   | { action: 'leave', reason: 'follow_company' }} FieldAnswer
 */

/**
 * Candidates for placing a resolved value: a multiselect fact's values in order, otherwise answerCandidates.
 * @param {import('../answers.js').FactEntry|null} fact
 * @param {unknown} value
 * @param {string|null} board
 * @returns {Array<{ value: unknown, rank: number }>}
 */
export function candidatesFor(fact, value, board = null) {
  if (fact && fact.type === 'multiselect' && Array.isArray(fact.value)) return fact.value.map((v, i) => ({ value: v, rank: i + 1 }));
  return answerCandidates(fact, value, board);
}

/**
 * @typedef {Object} ResolveCtx
 * @property {import('../answers.js').AnswerBank} bank
 * @property {string|null} accountEmail
 * @property {Readonly<Record<string, string>>} [contactLabels]
 * @property {string|null} [board]
 * @property {Readonly<Record<string, string>>} [oneTime]
 * @property {number|null} [salaryFloor] the application's resolved floor (its own, else the bank's)
 * @property {{ files: Record<string, string>, employerCorpus: string[] }} [facts] data-files facts (data-facts.js)
 * @property {string|null} [company] the application's company
 * @property {RegExp} [consentRe] widens CONSENT_LABEL_RE (the profile's own regex)
 * @property {RegExp} [sensitiveRe] widens SENSITIVE_LABEL_RE (the profile's own regex)
 */

/**
 * @param {{ question: string, kind: string, required: boolean, options: string[], probe?: boolean }} field
 *   `probe`: the value is resolved before the control's options exist (a search box or a listbox); a
 *   multiselect fact then fills with its first value and the caller matches the whole ranked list.
 * @param {ResolveCtx} ctx
 * @returns {FieldAnswer}
 */
export function resolveFieldAnswer(field, ctx) {
  const question = typeof field?.question === 'string' ? field.question : '';
  // The ONE label key (K4): computed once, used by the follow, empty, one-time, contact, bank and synonym tiers.
  const norm = normalizeLabel(question);
  const required = Boolean(field?.required);
  const options = Array.isArray(field?.options) ? field.options.filter((o) => typeof o === 'string') : [];
  const kind = typeof field?.kind === 'string' ? field.kind : '';
  const probe = field?.probe === true;
  const labels = ctx.contactLabels && typeof ctx.contactLabels === 'object' ? ctx.contactLabels : {};
  const consent = CONSENT_LABEL_RE.test(question) || Boolean(ctx.consentRe && ctx.consentRe.test(question));
  const sensitive = consent || SENSITIVE_LABEL_RE.test(question) || Boolean(ctx.sensitiveRe && ctx.sensitiveRe.test(question));
  /** @param {string} reason @param {string|null} bankKey */
  const none = (reason, bankKey = null) => (required ? /** @type {FieldAnswer} */ ({ action: 'park', reason, bankKey }) : /** @type {FieldAnswer} */ ({ action: 'skip_optional', reason }));

  if (/^follow\b/.test(norm)) return { action: 'leave', reason: 'follow_company' };
  if (!norm) return { action: 'park', reason: 'empty_question', bankKey: null };
  if (!FIELD_KINDS.includes(kind)) return { action: 'park', reason: 'unsupported_field_kind', bankKey: null };

  // 1. one_time: a human's answer for THIS application and this exact label wins over everything.
  const oneTime = ctx.oneTime && typeof ctx.oneTime === 'object' ? ctx.oneTime : null;
  if (oneTime && Object.prototype.hasOwnProperty.call(oneTime, norm) && typeof oneTime[norm] === 'string' && oneTime[norm].trim()) {
    return finishValue('one_time', oneTime[norm], kind, options, 'one_time', null, null, null);
  }

  // 2. salary_floor: only a plain base-annual text field; every other compensation shape parks.
  if (SALARY_LABEL_RE.test(question) || HOURLY_RE.test(question)) {
    const floor = ctx.salaryFloor === null || ctx.salaryFloor === undefined || ctx.salaryFloor === '' ? null : Number(ctx.salaryFloor);
    if (kind === 'text' && !CURRENT_COMP_RE.test(question)) {
      const cc = classifyCompensationLabel(question, { controlType: 'text', floor: floor !== null && Number.isFinite(floor) ? floor : null });
      if (cc.category === 'fill' && cc.value !== null) return { action: 'fill', value: String(cc.value), bankKey: 'salary_floor', source: 'salary_floor' };
    }
    return { action: 'park', reason: 'compensation_question', bankKey: null };
  }

  // 3. contact (never for a sensitive label: the gate would refuse the source).
  /** @type {string|null} */
  const contactKey = Object.prototype.hasOwnProperty.call(labels, norm) && typeof /** @type {any} */ (labels)[norm] === 'string' ? /** @type {any} */ (labels)[norm] : null;
  if (contactKey && !sensitive) {
    const fact = ctx.bank.facts.get(contactKey);
    let value = fact && typeof fact.value === 'string' && fact.value.trim() ? fact.value.trim() : null;
    if (!value && contactKey === 'email' && typeof ctx.accountEmail === 'string' && ctx.accountEmail.trim()) value = ctx.accountEmail.trim();
    if (!value) return none('no_bank_fact', contactKey);
    return finishValue(contactKey, value, kind, options, 'contact', null, null, null);
  }

  // 4. bank: learned, alias, then the hard-coded synonym table.
  const normBank = norm;
  /** @type {{ key: string, tier: 'learned'|'alias'|'synonym', polarity: 'same'|'invert' }|null} */
  let label = ctx.bank.labels.get(normBank) ?? null;
  if (!label && Object.prototype.hasOwnProperty.call(SYNONYM_TABLE, normBank)) {
    const synKey = /** @type {any} */ (SYNONYM_TABLE)[normBank];
    if (ctx.bank.facts.has(synKey)) label = { key: synKey, tier: 'synonym', polarity: 'same' };
  }
  if (label) {
    if (label.tier === 'synonym' && sensitive) return none('not_exact_learned', label.key);
    const fact = ctx.bank.facts.get(label.key);
    if (!fact || fact.value === undefined) return none('no_bank_fact', label.key);
    if (fact.type === 'multiselect') return fillMultiselect(fact, label, kind, options, probe);
    const resolved = fact.type === 'boolean' && label.polarity === 'invert' ? !fact.value : fact.value;
    return finishValue(label.key, resolved, kind, options, label.tier, fact.type, fact, ctx.board ?? null);
  }
  if (consent) return { action: 'park', reason: 'consent_requires_bank_key', bankKey: null };

  // 5. derived (never for a sensitive label).
  if (!sensitive) {
    const d = deriveFromData(question, kind, options, ctx);
    if (d) return d;
  }
  return none('no_exact_match');
}

/**
 * A multiselect fact into a select/radio: the first value that yields exactly one option. Into a probe
 * (search box, listbox before its options are read): the first value, the caller matches the ranked list.
 * @param {import('../answers.js').FactEntry} fact
 * @param {{ key: string, tier: 'learned'|'alias'|'synonym' }} label
 * @param {string} kind @param {string[]} options @param {boolean} probe
 * @returns {FieldAnswer}
 */
function fillMultiselect(fact, label, kind, options, probe) {
  const vals = Array.isArray(fact.value) ? fact.value.filter((v) => typeof v === 'string' && v.trim()) : [];
  if (vals.length === 0) return { action: 'park', reason: 'no_bank_fact', bankKey: label.key };
  if (kind === 'select' || kind === 'radio') {
    if (options.length === 0) return { action: 'park', reason: 'no_options', bankKey: label.key };
    for (let i = 0; i < vals.length; i++) {
      const m = matchCandidates([{ value: vals[i], rank: 1 }], options, label.key);
      if (m.ok) return i > 0 ? { action: 'fill', value: m.selectedOption, bankKey: label.key, source: label.tier, fallbackRank: i + 1 } : { action: 'fill', value: m.selectedOption, bankKey: label.key, source: label.tier };
    }
    return { action: 'park', reason: 'no_exact_option', bankKey: label.key };
  }
  if (probe && kind === 'text') return { action: 'fill', value: vals[0], bankKey: label.key, source: label.tier };
  return { action: 'park', reason: 'unsupported_fact_type', bankKey: label.key };
}

/**
 * Derived facts. Today one: "previously worked for <X>" where X is the application's own company -> No when
 * the owner's employer files never name X (whole-file, case-insensitive substring); any hit, an empty data
 * set, or any other shape parks (or returns null when the label is not this question at all).
 * @param {string} question @param {string} kind @param {string[]} options @param {ResolveCtx} ctx
 * @returns {FieldAnswer|null}
 */
function deriveFromData(question, kind, options, ctx) {
  const m = PREVIOUSLY_WORKED_RE.exec(question);
  if (!m) return null;
  const x = m[1].trim();
  const nx = normalizeCompany(x);
  const nc = normalizeCompany(ctx.company ?? '');
  if (!nx || !nc || nx !== nc) return null;
  const corpus = ctx.facts && Array.isArray(ctx.facts.employerCorpus) ? ctx.facts.employerCorpus : [];
  if (corpus.length === 0) return { action: 'park', reason: 'no_data_facts', bankKey: 'previously_worked' };
  const needles = [...new Set([x.toLowerCase(), nx, String(ctx.company ?? '').toLowerCase().trim()].filter(Boolean))];
  const hit = corpus.some((t) => { const lower = t.toLowerCase(); return needles.some((n) => lower.includes(n)); });
  if (hit) return { action: 'park', reason: 'employer_named_in_data', bankKey: 'previously_worked' };
  return finishValue('previously_worked', false, kind, options, 'derived', 'boolean', null, null);
}

/**
 * @param {string} key
 * @param {unknown} value
 * @param {string} kind
 * @param {string[]} options
 * @param {AnswerSource} source
 * @param {string|null} factType
 * @param {import('../answers.js').FactEntry|null} fact the bank fact (ranked fallbacks), null for non-bank values
 * @param {string|null} board the listing's board candidate (how_did_you_hear only)
 * @returns {FieldAnswer}
 */
function finishValue(key, value, kind, options, source, factType, fact, board) {
  const isBool = factType === 'boolean' || typeof value === 'boolean';
  if (kind === 'checkbox') {
    if (!isBool) return { action: 'park', reason: 'checkbox_needs_boolean_fact', bankKey: key };
    return { action: 'fill', value: Boolean(value), bankKey: key, source };
  }
  const token = isBool ? (value ? 'yes' : 'no') : String(value);
  if (kind === 'select' || kind === 'radio') {
    if (options.length === 0) return { action: 'park', reason: 'no_options', bankKey: key };
    const candidates = isBool || !fact ? [{ value: token, rank: 1 }] : answerCandidates(fact, value, board);
    const m = matchCandidates(candidates, options, key);
    if (!m.ok) return { action: 'park', reason: 'no_exact_option', bankKey: key };
    return m.rank > 1 ? { action: 'fill', value: m.selectedOption, bankKey: key, source, fallbackRank: m.rank } : { action: 'fill', value: m.selectedOption, bankKey: key, source };
  }
  const text = isBool ? (value ? 'Yes' : 'No') : sanitizeValue(value);
  if (!text.trim()) return { action: 'park', reason: 'no_bank_fact', bankKey: key };
  return { action: 'fill', value: text, bankKey: key, source };
}
