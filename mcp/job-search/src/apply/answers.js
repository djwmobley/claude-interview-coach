// @ts-check
/**
 * Screening-question answer bank and matcher (apply pipeline slice 4, plan
 * `let-s-brainstorm-a-bit-humble-umbrella.md` section "4. Screening questions", amended by the slice-4
 * spec-adversary pass, 2026-08-31). The amended spec OVERRIDES the plan's literal wording where they
 * differ; this file implements the amendment, not the original plan text:
 *
 *   - The bank stores structured FACTS (booleans/enums/multiselect-sets/free text), never answer
 *     strings addressed to a specific site's wording.
 *   - NO similarity scoring, ever. Matching a question label to a canonical key is exactly three
 *     exact-match tiers, checked in this order: (1) the bank's own "learned" label store (a label
 *     previously confirmed correct), (2) the bank's hand-authored "aliases" for that key, (3) a small,
 *     hard-coded synonym table. Only a tier-1 (learned) hit ever auto-answers; tiers 2 and 3 always
 *     produce a parked SUGGESTION for a human to confirm.
 *   - Confirming a suggestion promotes that exact label into the learned store (appendLearnedLabel),
 *     so the same label auto-answers next time. This module exposes that as a pure text transform;
 *     wiring it to a dashboard action is a later slice's concern (see the PR body's scope note).
 *   - Polarity (does "yes" mean the fact is true or false for THIS alias) is hand-authored per alias,
 *     never inferred from the wording -- see the "::" alias modifier below.
 *   - Option matching is exact equality after a single pinned normalization (normalizeText): lowercase,
 *     trim, collapse whitespace, strip trailing punctuation, KEEP parentheticals. Zero or two-or-more
 *     candidates both park; only exactly one candidate is ever selected.
 *   - Control-type totality: 'text' | 'radio' | 'checkbox-group' | 'boolean' | 'multiselect' each have
 *     their own park rules; anything else (including undefined/null/a typo) parks as
 *     'unsupported_control_type'. This is CONTROL_TYPES below -- the single closed list every switch in
 *     this file is checked against.
 *   - EEO race/ethnicity (and any other key that needs it) gets a semantic-enum-to-site-option taxonomy
 *     (EEO_TAXONOMY), because the same canonical answer ("White, not Hispanic or Latino") is spelled
 *     differently on every ATS.
 *   - Salary/compensation (Damian's ruling, amended 2026-09-03): never apply to hourly-rate jobs. An
 *     HOURLY-shaped question is a disqualifier signal and is NEVER filled, regardless of a configured
 *     floor. Bonus/OTE/relocation/equity/stock/RSU/signing-on/total-comp and any range or unresolved
 *     unit-selector shape always park too. Only a plain 'text' control asking for a BASE ANNUAL figure,
 *     with a configured salary_floor, ever auto-fills -- see classifyCompensationLabel below, which
 *     entirely replaces the prior resolveSalaryAnswer/2080-hourly-derivation design.
 *
 * The bank file (data/apply-answers.md under this package, gitignored -- see data/apply-answers.example.md
 * for the tracked, de-identified format reference) is a human-edited markdown-like file. Every line inside
 * a "## key" section is matched by its own regex prefix (type:/value:/aliases:/learned:/fallback:), independent of
 * position -- a human reordering, inserting, or deleting lines never breaks parsing, per the house rule
 * against positional/contiguity assumptions on a human-edited file (see also src/core/config.js's own
 * CRLF-normalization precedent, mirrored here: `\r\n` is normalized to `\n` before anything else runs).
 */
import { JobSearchError } from '../core/errors.js';

/** Section-header key shape: sql/CHECK-constraint-style closed grammar, not free text. */
export const SECTION_KEY_RE = /^[a-z][a-z0-9_]*$/;

/** Fact types a "## key" section may declare. Closed, total. */
export const FACT_TYPES = Object.freeze(['enum', 'boolean', 'text', 'multiselect']);

/** Control-type totality (spec: "each with per-type park rules ... unknown control type parks"). */
export const CONTROL_TYPES = Object.freeze(['text', 'radio', 'checkbox-group', 'boolean', 'multiselect']);

/**
 * Strip a trailing required marker ("*" and surrounding whitespace). The same strip matchQuestion applies to
 * a question for a stripRequiredMark profile, so a bank label can never be stricter than the question.
 * @param {unknown} s
 * @returns {string}
 */
export function stripRequiredMark(s) {
  return typeof s === 'string' ? s.replace(/^[\s*]+|[\s*]+$/g, '') : '';
}

/**
 * The key a one-time (per-application) answer is stored and looked up under: normalizeLabel (the K3 steps).
 * @param {unknown} s
 * @returns {string}
 */
export function oneTimeKey(s) {
  return normalizeLabel(s);
}

/**
 * The ONE normalizer for every label comparison and key against bank labels (parse, match, write, verify,
 * assisted lookups, one-time keys), the K3 steps: lowercase, whitespace runs to one space, trim, strip a leading
 * [ *] run, strip a trailing [ *.,;:!?] run. No profile flag involved.
 * @param {unknown} s
 * @returns {string}
 */
export function normalizeLabel(s) {
  if (typeof s !== 'string') return '';
  // Pinned order (spec K3): lowercase, every \s run -> one space, trim, strip a leading [ *] run, strip a
  // trailing [ *.,;:!?] run. No NFC/NFKC, no locale folding; everything else (parens, interior *, fullwidth
  // star, ellipsis, zero-width) is kept. Does not call normalizeText (K7).
  return s.toLowerCase().replace(/\s+/g, ' ').trim().replace(/^[ *]+/, '').replace(/[ *.,;:!?]+$/, '');
}

/**
 * True when a label is a "follow <company>" opt-in. Uses the same key as every other label comparison.
 * @param {unknown} s
 * @returns {boolean}
 */
export function isFollowLabel(s) {
  return /^follow\b/.test(normalizeLabel(s));
}

/**
 * Re-key stored one-time answers ({ key: { source, value } }) under normalizeLabel. Only human answers count.
 * Keys that collide under the new key: equal values (after trim) keep one; differing values drop both (and
 * any later key landing there), so the field parks instead of guessing.
 * @param {unknown} stored
 * @returns {Record<string, string>}
 */
export function rekeyOneTime(stored) {
  /** @type {Record<string, string>} */
  const out = {};
  /** @type {Set<string>} */
  const dropped = new Set();
  const src = stored && typeof stored === 'object' ? /** @type {Record<string, any>} */ (stored) : {};
  for (const [k, e] of Object.entries(src)) {
    if (!(e && typeof e === 'object' && e.source === 'human' && typeof e.value === 'string')) continue;
    const key = normalizeLabel(k);
    if (!key || dropped.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(out, key)) {
      if (out[key].trim() !== e.value.trim()) {
        delete out[key];
        dropped.add(key);
      }
      continue;
    }
    out[key] = e.value;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------
// normalizeText: the ONE pinned normalization every exact-match comparison in this file goes through.
// ---------------------------------------------------------------------------------------------------

/**
 * Lowercase, trim, collapse internal whitespace runs to one space, strip trailing punctuation (a run of
 * `. , ; : ! ?` at the very end) -- but a trailing `)` is never stripped: a parenthetical is meaningful
 * content ("White (Not Hispanic or Latino)"), not punctuation to discard. Applied identically to question
 * labels, bank aliases/learned labels, and every site option string, so every comparison in this module
 * is a plain `===` after this one transform, never a fuzzy/similarity comparison.
 * @param {unknown} s
 * @returns {string}
 */
export function normalizeText(s) {
  if (typeof s !== 'string') return '';
  return s.toLowerCase().trim().replace(/\s+/g, ' ').replace(/[.,;:!?]+$/g, '');
}

// ---------------------------------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------------------------------

/**
 * @typedef {Object} FactEntry
 * @property {string} key
 * @property {'enum'|'boolean'|'text'|'multiselect'|null} type
 * @property {string|boolean|string[]|undefined} value
 * @property {Array<{ rank: number, value: string }>} [fallbacks] present only on a FALLBACK_KEYS enum key
 *   that declares `fallback:` lines; sorted by rank ascending (rank 2 first)
 */

/**
 * @typedef {Object} LabelEntry
 * @property {string} key canonical fact key this label resolves to
 * @property {'alias'|'learned'} tier
 * @property {'same'|'invert'} polarity only meaningful for boolean-type keys
 */

/**
 * @typedef {Object} AnswerBank
 * @property {Map<string, FactEntry>} facts key -> fact
 * @property {Map<string, LabelEntry>} labels normalizeText(label) -> LabelEntry (global namespace: an
 *   alias/learned label may resolve to exactly one key, full stop -- registering the same normalized
 *   label twice, whether under the same key or a different one, whether alias or learned, is fatal)
 * @property {{ salary_floor: number|null }} meta
 */

const SECTION_RE = /^##\s+(\S+)\s*$/;
const TYPE_RE = /^type:\s*(\S+)\s*$/;
const VALUE_RE = /^value:\s*(.+)$/;
const ALIASES_RE = /^aliases:\s*(.+?)(?:\s*::\s*(\S+))?\s*$/;
const LEARNED_RE = /^learned:\s*(.+)$/;
const SALARY_FLOOR_RE = /^salary_floor:\s*(\d+(?:\.\d+)?)\s*$/;
/** Any line starting with `fallback:`; the strict shape is FALLBACK_BODY_RE, anything else is fatal. */
const FALLBACK_RE = /^fallback:(.*)$/;
const FALLBACK_BODY_RE = /^\s*(\d+)\s*\|\s*(\S.*?)\s*$/;

/**
 * Keys allowed to carry `fallback: <rank> | <value>` lines (answer-fallback spec F1). A code-level opt-in,
 * not a bank-file setting: a fallback line on any other key is a fatal parse error, so a hand edit can
 * never quietly widen where ranked fallbacks apply. phone_device_type added 2026-10-06 (operator ruling:
 * Mobile vs Cell does not matter, take whichever the site offers; not a sensitive class).
 */
export const FALLBACK_KEYS = Object.freeze(['how_did_you_hear', 'phone_device_type']);

/**
 * @param {Map<string, LabelEntry>} labels
 * @param {string} label already-normalized
 * @param {string} key
 * @param {'alias'|'learned'} tier
 * @param {'same'|'invert'} polarity
 * @param {number} lineNo 1-based, for the error message only
 */
function registerLabel(labels, label, key, tier, polarity, lineNo) {
  if (!label) throw new JobSearchError('VALIDATION', `apply-answers.md: empty ${tier} label under key "${key}" (line ${lineNo})`, { details: { key, line: lineNo } });
  const existing = labels.get(label);
  if (existing) {
    // Same key, same tier, same polarity: the same label written twice in one entry. Silent no-op.
    if (existing.key === key && existing.tier === tier && existing.polarity === polarity) return;
    throw new JobSearchError(
      'VALIDATION',
      `apply-answers.md: duplicate label "${label}" -- already resolves to key "${existing.key}" (${existing.tier}), cannot also resolve to key "${key}" (${tier}) at line ${lineNo}`,
      { details: { label, first_key: existing.key, key, line: lineNo } },
    );
  }
  labels.set(label, { key, tier, polarity });
}

/**
 * Parse data/apply-answers.md's format into an AnswerBank. Fatal (throws JobSearchError VALIDATION,
 * never a silent partial parse) on: a malformed section key, a duplicate section key, a duplicate
 * type:/value: line within one section, a duplicate alias/learned label anywhere in the file (including
 * an alias colliding with a learned label, or with itself), an unrecognized non-blank line, a missing
 * type: or value: for a fact that requires one, an invert polarity on a non-boolean key, or a boolean
 * value: that is not literally "true"/"false".
 *
 * CRLF is normalized to LF before line-splitting (src/core/config.js's own precedent). Every field within
 * a section is matched by its own regex against the trimmed line, independent of the OTHER lines' order
 * or position -- a human inserting a new alias between two existing ones, or moving `type:` below
 * `aliases:`, parses identically to the original order.
 *
 * Ranked fallbacks (answer-fallback spec F1): `fallback: <rank> | <value>`, integer rank >= 2 (the value:
 * line is rank 1). Fatal on: a key not in FALLBACK_KEYS, a key with an EEO_TAXONOMY table, any type other
 * than enum, a malformed line, a rank below 2, a duplicate rank, or a fallback equal (normalizeText) to the
 * value or to another fallback. Priority is by rank number, never by line order.
 * @param {unknown} rawText
 * @param {{ fallbackKeys?: readonly string[] }} [opts] test seam only; production always uses FALLBACK_KEYS
 * @returns {AnswerBank}
 */
export function parseAnswerBank(rawText, opts = {}) {
  const fallbackKeys = opts.fallbackKeys ?? FALLBACK_KEYS;
  if (typeof rawText !== 'string') throw new JobSearchError('VALIDATION', 'apply-answers.md: content must be a string');
  const text = rawText.replace(/\r\n/g, '\n');
  const lines = text.split('\n');

  /** @type {Map<string, FactEntry>} */
  const facts = new Map();
  /** @type {Map<string, LabelEntry>} */
  const labels = new Map();
  /** @type {{ salary_floor: number|null }} */
  const meta = { salary_floor: null };

  /** @type {string|null} */
  let currentKey = null;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    const line = rawLine.trim();
    const lineNo = i + 1;
    if (!line) continue;
    if (line.startsWith('#') && !line.startsWith('##')) continue; // comment line, anywhere in the file

    const sectionMatch = SECTION_RE.exec(line);
    if (sectionMatch) {
      const key = sectionMatch[1];
      if (!SECTION_KEY_RE.test(key)) {
        throw new JobSearchError('VALIDATION', `apply-answers.md: section key "${key}" must match ${SECTION_KEY_RE} (line ${lineNo})`, { details: { key, line: lineNo } });
      }
      if (facts.has(key)) {
        throw new JobSearchError('VALIDATION', `apply-answers.md: duplicate key "${key}" (line ${lineNo})`, { details: { key, line: lineNo } });
      }
      facts.set(key, { key, type: null, value: undefined });
      currentKey = key;
      continue;
    }

    if (currentKey === null) {
      const salaryMatch = SALARY_FLOOR_RE.exec(line);
      if (salaryMatch) {
        if (meta.salary_floor !== null) throw new JobSearchError('VALIDATION', `apply-answers.md: duplicate salary_floor (line ${lineNo})`, { details: { line: lineNo } });
        meta.salary_floor = Number(salaryMatch[1]);
        continue;
      }
      throw new JobSearchError('VALIDATION', `apply-answers.md: unrecognized top-level line (line ${lineNo}): "${rawLine.slice(0, 120)}"`, { details: { line: lineNo } });
    }

    const fact = /** @type {FactEntry} */ (facts.get(currentKey));

    const typeMatch = TYPE_RE.exec(line);
    if (typeMatch) {
      if (fact.type !== null) throw new JobSearchError('VALIDATION', `apply-answers.md: duplicate "type:" under key "${currentKey}" (line ${lineNo})`, { details: { key: currentKey, line: lineNo } });
      if (!FACT_TYPES.includes(/** @type {any} */ (typeMatch[1]))) {
        throw new JobSearchError('VALIDATION', `apply-answers.md: key "${currentKey}" has unknown type "${typeMatch[1]}" (line ${lineNo}); must be one of ${FACT_TYPES.join(', ')}`, { details: { key: currentKey, line: lineNo } });
      }
      fact.type = /** @type {any} */ (typeMatch[1]);
      continue;
    }

    const valueMatch = VALUE_RE.exec(line);
    if (valueMatch) {
      if (fact.value !== undefined) throw new JobSearchError('VALIDATION', `apply-answers.md: duplicate "value:" under key "${currentKey}" (line ${lineNo})`, { details: { key: currentKey, line: lineNo } });
      fact.value = valueMatch[1].trim();
      continue;
    }

    const aliasMatch = ALIASES_RE.exec(line);
    if (aliasMatch) {
      const modifier = aliasMatch[2] ?? null;
      if (modifier !== null && modifier !== 'invert') {
        throw new JobSearchError('VALIDATION', `apply-answers.md: unrecognized alias modifier "${modifier}" under key "${currentKey}" (line ${lineNo}); only "invert" is recognized`, { details: { key: currentKey, line: lineNo } });
      }
      const label = normalizeLabel(aliasMatch[1]);
      registerLabel(labels, label, currentKey, 'alias', modifier === 'invert' ? 'invert' : 'same', lineNo);
      continue;
    }

    const learnedMatch = LEARNED_RE.exec(line);
    if (learnedMatch) {
      const label = normalizeLabel(learnedMatch[1]);
      registerLabel(labels, label, currentKey, 'learned', 'same', lineNo);
      continue;
    }

    const fallbackMatch = FALLBACK_RE.exec(line);
    if (fallbackMatch) {
      const body = FALLBACK_BODY_RE.exec(fallbackMatch[1]);
      if (!body) {
        throw new JobSearchError('VALIDATION', `apply-answers.md: malformed "fallback:" under key "${currentKey}" (line ${lineNo}); expected "fallback: <rank> | <value>"`, { details: { key: currentKey, line: lineNo } });
      }
      const rank = Number(body[1]);
      if (!Number.isInteger(rank) || rank < 2) {
        throw new JobSearchError('VALIDATION', `apply-answers.md: fallback rank must be an integer >= 2 under key "${currentKey}" (line ${lineNo}); the value: line is rank 1`, { details: { key: currentKey, line: lineNo } });
      }
      const list = fact.fallbacks ?? (fact.fallbacks = []);
      if (list.some((f) => f.rank === rank)) {
        throw new JobSearchError('VALIDATION', `apply-answers.md: duplicate fallback rank ${rank} under key "${currentKey}" (line ${lineNo})`, { details: { key: currentKey, line: lineNo } });
      }
      list.push({ rank, value: body[2] });
      continue;
    }

    throw new JobSearchError('VALIDATION', `apply-answers.md: unrecognized line under key "${currentKey}" (line ${lineNo}): "${rawLine.slice(0, 120)}"`, { details: { key: currentKey, line: lineNo } });
  }

  for (const [key, fact] of facts) {
    if (!fact.type) throw new JobSearchError('VALIDATION', `apply-answers.md: key "${key}" is missing "type:"`, { details: { key } });
    if (fact.type !== 'text' && fact.value === undefined) {
      throw new JobSearchError('VALIDATION', `apply-answers.md: key "${key}" (type ${fact.type}) is missing "value:"`, { details: { key } });
    }
    if (fact.type === 'boolean' && fact.value !== undefined) {
      const v = String(fact.value).toLowerCase();
      if (v !== 'true' && v !== 'false') {
        throw new JobSearchError('VALIDATION', `apply-answers.md: key "${key}" (type boolean) value must be "true" or "false", got "${fact.value}"`, { details: { key } });
      }
      fact.value = v === 'true';
    }
    if (fact.type === 'multiselect' && typeof fact.value === 'string') {
      fact.value = fact.value.split(',').map((s) => s.trim()).filter(Boolean);
    }
    if (fact.fallbacks) {
      if (!fallbackKeys.includes(key)) {
        throw new JobSearchError('VALIDATION', `apply-answers.md: key "${key}" has "fallback:" lines but is not in FALLBACK_KEYS (${FALLBACK_KEYS.join(', ')})`, { details: { key } });
      }
      if (Object.prototype.hasOwnProperty.call(EEO_TAXONOMY, key)) {
        throw new JobSearchError('VALIDATION', `apply-answers.md: key "${key}" has an EEO_TAXONOMY table; "fallback:" lines are not allowed on it`, { details: { key } });
      }
      if (fact.type !== 'enum') {
        throw new JobSearchError('VALIDATION', `apply-answers.md: key "${key}" is type ${fact.type}; "fallback:" lines are only allowed on type enum`, { details: { key } });
      }
      const seen = new Set([normalizeText(fact.value)]);
      for (const fb of fact.fallbacks) {
        const n = normalizeText(fb.value);
        if (seen.has(n)) {
          throw new JobSearchError('VALIDATION', `apply-answers.md: key "${key}" fallback rank ${fb.rank} equals the value or another fallback ("${fb.value}")`, { details: { key, rank: fb.rank } });
        }
        seen.add(n);
      }
      fact.fallbacks.sort((a, b) => a.rank - b.rank);
    }
  }

  // Polarity is only ever meaningful for a boolean key: an "invert" modifier on an enum/text/multiselect
  // alias has no defined meaning (there is no true/false to flip), so it is a bank authoring error caught
  // here, fatally, rather than silently ignored at match time.
  for (const [label, entry] of labels) {
    if (entry.polarity === 'invert') {
      const fact = facts.get(entry.key);
      if (!fact || fact.type !== 'boolean') {
        throw new JobSearchError('VALIDATION', `apply-answers.md: label "${label}" uses "::invert" but key "${entry.key}" is not type boolean`, { details: { label, key: entry.key } });
      }
    }
  }

  return { facts, labels, meta };
}

/**
 * Append a new `learned:` line to an existing "## key" section's block, preserving every other byte of
 * the file untouched (no reformatting, no reordering). Idempotent: if the exact normalized label is
 * already a learned entry under that key, returns the input unchanged. This is the pure text-transform
 * half of "confirming a suggestion promotes it to the learned store" (spec section 4) -- wiring it to a
 * dashboard action is left to the slice that builds the question-answer card (out of this slice's scope;
 * see the PR body).
 * Refuses (logs and returns bankText UNCHANGED, never throws) when `label` itself classifies as HOURLY or
 * COMPONENT (classifyCompensationLabel below) -- the ruling's "gate before learned answers" requirement
 * applies here too: a human confirming a one-time hourly/bonus/OTE/relocation/etc answer must never
 * promote that label into the learned store, or the NEXT posting with the same wording would silently
 * auto-fill from it. Every other category (not_compensation, ambiguous_dual_unit, range, unit_selector,
 * unclassified) is fine to learn -- only HOURLY and COMPONENT are refused, per spec.
 * @param {string} bankText
 * @param {string} key
 * @param {string} label raw (un-normalized) label text, exactly as seen on the page
 * @returns {string | { written: false, reason: 'label_collision' | 'empty_label' }} the new text, or a refusal
 *   object when the label's key collides with a different entry's alias or learned label, or is empty
 */
export function appendLearnedLabel(bankText, key, label) {
  if (typeof bankText !== 'string') throw new JobSearchError('VALIDATION', 'appendLearnedLabel: bankText must be a string');
  const compClass = classifyCompensationLabel(label);
  if (compClass.category === 'hourly' || compClass.category === 'component') {
    // eslint-disable-next-line no-console
    console.warn(`appendLearnedLabel: refusing to learn a ${compClass.category} label under key "${key}": "${String(label).slice(0, 200)}"`);
    return bankText;
  }
  const text = bankText.replace(/\r\n/g, '\n');
  const lines = text.split('\n');
  let start = -1;
  let end = lines.length;
  for (let i = 0; i < lines.length; i++) {
    const m = SECTION_RE.exec(lines[i].trim());
    if (m && m[1] === key) {
      start = i;
      continue;
    }
    if (start !== -1 && m && m[1] !== key) {
      end = i;
      break;
    }
  }
  if (start === -1) throw new JobSearchError('VALIDATION', `appendLearnedLabel: key "${key}" not found in bank`, { details: { key } });

  const cleanLabel = stripRequiredMark(String(label));
  const normLabel = normalizeLabel(cleanLabel);
  if (normLabel === '') return { written: false, reason: 'empty_label' };
  // An alias OR learned line of this same entry with the same key already resolves it (a learned line next
  // to an alias of the same key would be a cross-tier parse error), so the text is returned unchanged.
  const alreadyLearned = lines.slice(start, end).some((l) => {
    const m2 = LEARNED_RE.exec(l.trim()) ?? ALIASES_RE.exec(l.trim());
    return m2 && normalizeLabel(m2[1]) === normLabel;
  });
  if (alreadyLearned) return bankText;

  // K6/K8: a label whose key is already an alias or learned label of a DIFFERENT entry is refused (a label
  // resolves to exactly one key); same-entry matches were handled above or dedupe at parse time.
  let section = null;
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    const sm = SECTION_RE.exec(t);
    if (sm) { section = sm[1]; continue; }
    if (section === null || section === key) continue;
    const am = ALIASES_RE.exec(t) ?? LEARNED_RE.exec(t);
    if (am && normLabel && normalizeLabel(am[1]) === normLabel) return { written: false, reason: 'label_collision' };
  }

  const newLine = `learned: ${cleanLabel}`;
  const updated = [...lines.slice(0, end), newLine, ...lines.slice(end)];
  return updated.join('\n');
}

// ---------------------------------------------------------------------------------------------------
// EEO taxonomy: canonical enum value <-> the differently-worded option text each site actually shows.
// ---------------------------------------------------------------------------------------------------

/**
 * Per-key taxonomy tables. Only eeo_race_ethnicity ships with real entries in this slice (the spec's own
 * worked example); any other key simply has no table, which taxonomyOptionsFor/taxonomyCanonicalFor
 * report as `null` -- callers fall back to a plain normalizeText(value) single-candidate match, never a
 * throw.
 */
export const EEO_TAXONOMY = Object.freeze({
  eeo_race_ethnicity: Object.freeze({
    white_not_hispanic_or_latino: Object.freeze([
      'White (Not Hispanic or Latino)',
      'White/Caucasian',
      'White',
      'Caucasian',
      'White (United States of America)',
    ]),
    black_or_african_american: Object.freeze([
      'Black or African American (Not Hispanic or Latino)',
      'Black or African American',
      'Black/African American',
    ]),
    hispanic_or_latino: Object.freeze([
      'Hispanic or Latino',
      'Hispanic/Latino',
    ]),
    asian: Object.freeze([
      'Asian (Not Hispanic or Latino)',
      'Asian',
    ]),
    american_indian_or_alaska_native: Object.freeze([
      'American Indian or Alaska Native (Not Hispanic or Latino)',
      'American Indian or Alaska Native',
    ]),
    native_hawaiian_or_pacific_islander: Object.freeze([
      'Native Hawaiian or Other Pacific Islander (Not Hispanic or Latino)',
      'Native Hawaiian or Other Pacific Islander',
    ]),
    two_or_more_races: Object.freeze([
      'Two or More Races (Not Hispanic or Latino)',
      'Two or More Races',
    ]),
    decline_to_answer: Object.freeze([
      'I do not wish to answer',
      'Decline to self-identify',
      'Prefer not to answer',
    ]),
  }),
  eeo_veteran: Object.freeze({
    not_protected_veteran: Object.freeze([
      'I am not a veteran',
      'not a protected veteran',
    ]),
  }),
});

/**
 * Keys whose taxonomy variants are an ORDERED preference list (each variant tried as its own candidate, the
 * first with exactly one matching option wins) instead of one union set. Veteran sites word the same answer
 * two ways and a form may offer both; the first-listed wording is the one taken.
 */
const ORDERED_TAXONOMY_KEYS = Object.freeze(['eeo_veteran']);

/**
 * Forward direction: canonical enum value -> the normalized set of site-option strings accepted for it.
 * `null` when no taxonomy is registered for that key (caller falls back to normalizeText(canonicalValue)).
 * @param {string} key
 * @param {unknown} canonicalValue
 * @returns {string[]|null}
 */
export function taxonomyOptionsFor(key, canonicalValue) {
  const table = /** @type {any} */ (EEO_TAXONOMY)[key];
  if (!table) return null;
  const list = table[String(canonicalValue)];
  if (!list) return null;
  return list.map((/** @type {string} */ s) => normalizeText(s));
}

/**
 * Reverse direction: a site's own option text -> the canonical enum value it represents, or `null` when
 * no taxonomy is registered for the key or the text matches no entry.
 * @param {string} key
 * @param {unknown} optionText
 * @returns {string|null}
 */
export function taxonomyCanonicalFor(key, optionText) {
  const table = /** @type {any} */ (EEO_TAXONOMY)[key];
  if (!table) return null;
  const norm = normalizeText(optionText);
  for (const [canonical, variants] of Object.entries(table)) {
    if (/** @type {string[]} */ (variants).some((v) => normalizeText(v) === norm)) return canonical;
  }
  return null;
}

// ---------------------------------------------------------------------------------------------------
// Option matching (0 or 2+ candidates park; exactly 1 is selected) and control-type totality.
// ---------------------------------------------------------------------------------------------------

/**
 * A fact's ordered answer candidates: the value: line (rank 1), then its fallbacks by rank.
 * @param {FactEntry} fact
 * @returns {Array<{ value: unknown, rank: number }>}
 */
export function candidateValues(fact) {
  return [{ value: fact.value, rank: 1 }, ...(fact.fallbacks ?? []).map((f) => ({ value: f.value, rank: f.rank }))];
}

/**
 * Candidates for placing `value` (already polarity-resolved) from `fact`: the ranked list when `value` is
 * the enum fact's own value, otherwise `value` alone (a boolean's 'yes'/'no' token, a multiselect token).
 * @param {FactEntry|null|undefined} fact
 * @param {unknown} value
 * @param {string|null} [board] the listing's board (boardCandidate), prepended for how_did_you_hear only
 * @returns {Array<{ value: unknown, rank: number }>}
 */
export function answerCandidates(fact, value, board = null) {
  /** @type {Array<{ value: unknown, rank: number }>} */
  const base = fact && fact.type === 'enum' && Array.isArray(fact.fallbacks) && fact.fallbacks.length > 0 && value === fact.value ? candidateValues(fact) : [{ value, rank: 1 }];
  // The listing's own job board (closed map, boardCandidate) leads the how_did_you_hear candidates.
  if (fact && fact.key === 'how_did_you_hear' && typeof board === 'string' && board) return [{ value: board, rank: 1 }, ...base];
  return base;
}

/**
 * The only listing sources that name a board a "how did you hear about us" picker offers: a CLOSED map
 * (keys compared after normalizeText); anything else is null and adds no candidate.
 */
const BOARD_BY_SOURCE = Object.freeze(/** @type {Record<string, string>} */ ({ linkedin: 'LinkedIn', indeed: 'Indeed' }));

/**
 * @param {unknown} source ic_job_listings.source
 * @returns {string|null}
 */
export function boardCandidate(source) {
  const k = normalizeText(typeof source === 'string' ? source : '');
  return k && Object.prototype.hasOwnProperty.call(BOARD_BY_SOURCE, k) ? BOARD_BY_SOURCE[k] : null;
}

/**
 * THE option matcher (answer-fallback spec F2), shared by match time (assisted/answers.js, resolveControl)
 * and save time (validateAnswerAgainstOptions). For each candidate in order: exact match after
 * normalizeText (or the key's EEO_TAXONOMY spellings); exactly one option -> pick it and stop; two or more
 * -> stop with 'multiple_candidates' WITHOUT trying later candidates; zero -> the next candidate. All zero
 * -> 'zero_candidates'.
 * @param {Array<{ value: unknown, rank: number }>} candidates
 * @param {string[]} siteOptions the control's own option texts, exactly as the page shows them
 * @param {string} key fact key (taxonomy lookup)
 * @returns {{ ok: true, selectedOption: string, rank: number } | { ok: false, reason: 'zero_candidates' } | { ok: false, reason: 'multiple_candidates', rank: number }}
 */
export function matchCandidates(candidates, siteOptions, key) {
  for (const c of candidates) {
    const variants = taxonomyOptionsFor(key, c.value);
    // Ordered keys: one acceptable set per variant, in order; every other key: one union set.
    const sets = variants && ORDERED_TAXONOMY_KEYS.includes(key) ? variants.map((v) => new Set([v])) : [new Set(variants ?? [normalizeText(String(c.value))])];
    for (const acceptable of sets) {
      const hits = [...new Set(siteOptions.filter((o) => acceptable.has(normalizeText(o))))];
      if (hits.length >= 2) return { ok: false, reason: 'multiple_candidates', rank: c.rank };
      if (hits.length === 1) return { ok: true, selectedOption: hits[0], rank: c.rank };
    }
  }
  return { ok: false, reason: 'zero_candidates' };
}

/**
 * resolveControl's adapter over matchCandidates: the ControlResult shape, with `fallbackRank` only when a
 * fallback (rank >= 2) was picked.
 * @param {unknown} rawValue
 * @param {string[]} siteOptions
 * @param {FactEntry} fact
 * @returns {ControlResult}
 */
function matchControlOption(rawValue, siteOptions, fact) {
  const m = matchCandidates(answerCandidates(fact, rawValue), siteOptions, fact.key);
  if (!m.ok) return { ok: false, reason: m.reason };
  return m.rank > 1 ? { ok: true, selectedOption: m.selectedOption, fallbackRank: m.rank } : { ok: true, selectedOption: m.selectedOption };
}

/**
 * @typedef {Object} ControlResult
 * @property {boolean} ok
 * @property {string} [reason] present when ok is false
 * @property {string|string[]|null} [selectedOption]
 * @property {string} [text] present for a 'text' control
 * @property {boolean} [checked] present for a 'boolean' control with no options list
 * @property {number} [fallbackRank] present only when a ranked fallback (rank >= 2) was selected
 */

/**
 * Total switch over CONTROL_TYPES; anything not in that list -- including undefined, null, or a typo --
 * returns `{ ok: false, reason: 'unsupported_control_type' }` rather than throwing, so a caller can park
 * the run uniformly regardless of why matching failed.
 * @param {{ controlType: unknown, fact: FactEntry, value: unknown, options?: unknown }} input
 * @returns {ControlResult}
 */
export function resolveControl({ controlType, fact, value, options }) {
  if (typeof controlType !== 'string' || !CONTROL_TYPES.includes(/** @type {any} */ (controlType))) {
    return { ok: false, reason: 'unsupported_control_type' };
  }
  switch (controlType) {
    case 'text': {
      const text = fact.type === 'boolean' ? (value ? 'Yes' : 'No') : String(value ?? '');
      return { ok: true, selectedOption: null, text };
    }
    case 'boolean': {
      if (!Array.isArray(options) || options.length === 0) {
        return { ok: true, selectedOption: null, checked: Boolean(value) };
      }
      return matchControlOption(value ? 'yes' : 'no', /** @type {string[]} */ (options), fact);
    }
    case 'radio':
    case 'checkbox-group': {
      if (!Array.isArray(options) || options.length === 0) return { ok: false, reason: 'no_options_provided' };
      return matchControlOption(value, /** @type {string[]} */ (options), fact);
    }
    case 'multiselect': {
      // Full-set semantics: every token in `value` must independently resolve to exactly one site
      // option, or the WHOLE match parks -- a partial multiselect answer (some boxes checked, others
      // silently skipped because they were ambiguous) is a worse failure mode than parking the run.
      if (!Array.isArray(options) || options.length === 0) return { ok: false, reason: 'no_options_provided' };
      if (!Array.isArray(value)) return { ok: false, reason: 'multiselect_value_not_array' };
      /** @type {string[]} */
      const selected = [];
      for (const token of value) {
        const m = matchControlOption(token, /** @type {string[]} */ (options), fact);
        if (!m.ok) return { ok: false, reason: `multiselect_${m.reason}` };
        selected.push(/** @type {string} */ (m.selectedOption));
      }
      return { ok: true, selectedOption: selected };
    }
    default:
      return { ok: false, reason: 'unsupported_control_type' };
  }
}

// ---------------------------------------------------------------------------------------------------
// The three-tier question matcher.
// ---------------------------------------------------------------------------------------------------

/**
 * Tier 3: a deliberately tiny, hard-coded (code, not bank-file) synonym table -- a last-resort net below
 * the bank's own hand-authored aliases for a handful of extremely common EEO/screening phrasings. Every
 * key here is already normalizeText()-shaped (lowercase ascii, no trailing punctuation) since it is
 * compared directly against an already-normalized incoming label. A synonym hit is NEVER an auto-answer
 * (only tier 1, the learned store, auto-answers) -- it parks with a suggestion exactly like an alias hit,
 * and confirming it promotes the label into the learned store the same way.
 */
export const SYNONYM_TABLE = Object.freeze({
  'are you eligible to work in this country': 'work_authorization',
  'are you eligible to work in the united states': 'work_authorization',
  'do you require visa sponsorship now or in the future': 'sponsorship_needed',
  'will you require sponsorship for employment visa status now or in the future': 'sponsorship_needed',
  'what is your race or ethnicity': 'eeo_race_ethnicity',
  'please select your gender': 'eeo_gender',
  'do you have a disability': 'eeo_disability',
  'are you a protected veteran': 'eeo_veteran',
});

/**
 * @param {FactEntry} fact
 * @param {'same'|'invert'} polarity
 * @returns {unknown}
 */
function applyPolarity(fact, polarity) {
  if (fact.type !== 'boolean') return fact.value;
  return polarity === 'invert' ? !fact.value : fact.value;
}

/**
 * @typedef {Object} MatchResult
 * @property {'learned'|'alias'|'synonym'|'none'} tier
 * @property {string|null} key
 * @property {'auto_answer'|'needs_human_suggestion'|'needs_human_no_match'} outcome
 * @property {unknown} [value] present when outcome is 'auto_answer'
 * @property {{ key: string, value: unknown }} [suggestion] present when outcome is 'needs_human_suggestion'
 * @property {ControlResult} [controlResult]
 * @property {string} [reason]
 */

/**
 * Match one screening-question label against the bank, exactly three tiers, checked in order, first hit
 * wins: (1) learned label store, (2) hand-authored alias, (3) built-in synonym table. NO similarity
 * scoring anywhere in this function -- every comparison is `normalizeText(a) === normalizeText(b)`.
 *
 * Only a tier-1 (learned) hit whose control also resolves cleanly can produce `outcome: 'auto_answer'`.
 * A tier-2/3 hit always parks with a suggestion, regardless of whether the control would have resolved
 * cleanly, because the label itself has not yet been confirmed correct for this exact phrasing. A label
 * matching no tier at all parks with no suggestion at all (never guesses).
 * @param {AnswerBank} bank
 * @param {{ label: unknown, controlType: unknown, options?: unknown }} input
 * @returns {MatchResult}
 */
export function matchQuestion(bank, input) {
  const normLabel = normalizeLabel(input.label);
  /** @type {LabelEntry|undefined} */
  let hit = bank.labels.get(normLabel);
  /** @type {'learned'|'alias'|'synonym'|null} */
  let tier = hit ? hit.tier : null;

  if (!hit) {
    const synonymKey = /** @type {any} */ (SYNONYM_TABLE)[normLabel];
    if (synonymKey && bank.facts.has(synonymKey)) {
      hit = { key: synonymKey, tier: 'alias', polarity: 'same' };
      tier = 'synonym';
    }
  }

  if (!hit || !tier) {
    return { tier: 'none', key: null, outcome: 'needs_human_no_match', reason: 'no_label_match' };
  }

  const fact = bank.facts.get(hit.key);
  if (!fact) {
    return { tier: 'none', key: null, outcome: 'needs_human_no_match', reason: 'key_not_in_bank' };
  }

  const resolvedValue = applyPolarity(fact, hit.polarity);
  const controlResult = fact.type === 'text' && input.controlType === undefined
    ? { ok: true, selectedOption: null, text: String(resolvedValue ?? '') }
    : resolveControl({ controlType: input.controlType, fact, value: resolvedValue, options: input.options });

  if (tier !== 'learned') {
    return {
      tier, key: hit.key, outcome: 'needs_human_suggestion',
      suggestion: { key: hit.key, value: resolvedValue },
      controlResult,
    };
  }
  if (!controlResult.ok) {
    return { tier: 'learned', key: hit.key, outcome: 'needs_human_no_match', reason: controlResult.reason, controlResult };
  }
  return { tier: 'learned', key: hit.key, outcome: 'auto_answer', value: resolvedValue, controlResult };
}

// ---------------------------------------------------------------------------------------------------
// Save-by-default split and pre-save option validation.
// ---------------------------------------------------------------------------------------------------

/**
 * Durable facts (boolean/enum/multiselect) save to the bank by default; a 'text' fact is narrative or
 * listing-scoped prose (e.g. "why do you want to work here") and never saves by default (spec: "Save-by-
 * default split"). The caller (the confirm/answer UI action, out of this slice's scope) is expected to
 * consult this before defaulting its own save checkbox.
 * @param {'enum'|'boolean'|'text'|'multiselect'|null|undefined} factType
 * @returns {boolean}
 */
export function isDurableFactType(factType) {
  return factType === 'boolean' || factType === 'enum' || factType === 'multiselect';
}

/**
 * Validate a candidate value against a field's own option list before it is ever written to the bank
 * (spec: "Saving an answer validates against the field's option list before writing to the bank"). No
 * options provided (a free-text field) trivially validates -- there is nothing to check a free-text
 * answer against. Reuses the exact same matchCandidates/taxonomy machinery match-time uses (spec F2), ranked
 * fallbacks included, so "would this save?" and "would this match?" can never silently disagree. `rank` is
 * present only when a fallback (rank >= 2) is the one that matched.
 * @param {FactEntry} fact
 * @param {unknown} value
 * @param {unknown} options
 * @returns {{ ok: true, rank?: number } | { ok: false, reason: 'zero_candidates'|'multiple_candidates' }}
 */
export function validateAnswerAgainstOptions(fact, value, options) {
  if (!Array.isArray(options) || options.length === 0) return { ok: true };
  const result = matchCandidates(answerCandidates(fact, value), /** @type {string[]} */ (options), fact.key);
  if (!result.ok) return { ok: false, reason: result.reason };
  return result.rank > 1 ? { ok: true, rank: result.rank } : { ok: true };
}

// ---------------------------------------------------------------------------------------------------
// Compensation-family classification (Damian's ruling, 2026-09-03, amended by the pre-authoring
// spec-adversary pass): never apply to hourly-rate jobs. Hourly is a disqualifier signal and is NEVER
// filled -- there is no hourly-from-annual derivation anywhere in this module any more. Bonus/OTE/
// relocation-as-benefit/equity/stock/RSU/signing-on/total-comp/package, a range shape, and an unresolved
// unit-selector shape always park. Only a plain 'text' control asking for a BASE ANNUAL figure, with a
// configured floor, ever auto-fills. This entirely replaces the pre-ruling resolveSalaryAnswer design.
// ---------------------------------------------------------------------------------------------------

/** Rule 1/2 cue: an explicit hourly-rate wording. Deliberately excludes bare "hour" -- "24-hour support"
 * and "Hours per week" never match; only a genuinely hourly-PAY phrasing gates here. Exported so
 * src/core/auto-apply-select.js's `hourly_pay` closed reason (a listing-level signal, not a screening
 * question) shares this exact cue rather than a private, potentially drifting copy. */
export const HOURLY_RE = /\bhourly\b|\bper\s+hour\b|\/\s*hrs?\b|\bhourly\s+rate\b|\bhourly\s+wage\b/i;

/** Rule 6 cue: an annual/base-salary wording a plain-text field may safely auto-fill from the floor. */
const BASE_ANNUAL_RE = /\bsalary\b|\bbase\s+salary\b|\bannual(?:ly)?\b|\bper\s+year\b|\/\s*yr\b|\bcompensation\s+expectation\b|\bdesired\s+pay\b|\bexpected\s+pay\b|\bpay\s+range\b/i;

/** Rule 3 cue: any compensation COMPONENT other than a single base-annual figure -- bonus, OTE,
 * on-target, commission, equity/stock (each with a negative lookahead so an unrelated DEI or
 * insider-trading-policy mention never trips it), RSU, signing-on, relocation-AS-A-BENEFIT (never a bare
 * "willing to relocate?" boolean, which mentions no assistance/bonus/stipend/etc word), total comp, or a
 * generic "package" (excluded when it reads as a shipment/delivery, e.g. "Package delivered?", via its own
 * negative lookahead -- the same pattern equity/stock already use). */
const COMPONENT_RE = /\bbonus\b|\bOTE\b|\bon[- ]target\b|\bcommission\b|\bequity\b(?!.{0,20}\b(diversity|inclusion)\b)|\bstock\b(?!.{0,20}\b(trading|insider|policy)\b)|\bRSU\b|\bsign(?:ing)?[- ]on\b|\brelocation\b.{0,20}\b(assistance|bonus|stipend|package|allowance|amount|expect)\b|\btotal\s+comp(?:ensation)?\b|\bpackage\b(?!.{0,20}\b(deliver(?:ed|y)?|shipp(?:ed|ing)?|track(?:ed|ing)?|courier|parcel)\b)/i;

/** Rule 4 cue: a bare "range" mention. Only meaningful once the outer gate (SALARY_LABEL_RE below) has
 * already established the label is compensation-family -- an unqualified "range" alone (a "date range")
 * never reaches this regex because it never passes the outer gate on its own. */
const RANGE_RE = /\brange\b/i;

/** Proximity cues folded into the outer gate: "rate expectation(s)" either order, and
 * expected/desired/target near a compensation word -- covers phrasings with no bare compensation noun at
 * all ("What is your rate expectation?", "Desired range"). */
const RATE_EXPECTATION_PROXIMITY_RE = /\brate\b(?:\s+\S+){0,4}\s*\bexpectations?\b|\bexpectations?\b(?:\s+\S+){0,4}\s*\brate\b/i;
const EXPECTED_DESIRED_TARGET_PROXIMITY_RE = /\b(?:expected|desired|target)\b(?:\s+\S+){0,4}\s*\b(?:compensation|pay|salary|wages?|remuneration|OTE|rate|range)\b/i;

/**
 * Noun-sense "rate" cue (post-review fix: a bare \brate\b over-parked every verb-sense "rate" -- "Rate
 * your proficiency with SQL", "Please rate your experience 1-5", "How would you rate your leadership?").
 * "Rate" only enters the compensation gate when it reads as a NOUN meaning a pay figure, never a verb
 * meaning "to score/evaluate": (a) the label IS exactly "rate", optionally decorated with a trailing colon
 * or asterisk, or wrapped in parentheses (a bare field label with no other words); (b) a pay word
 * immediately precedes "rate" (hourly/daily/day/pay/billing/bill/contract/salary/compensation rate); (c)
 * "rate" is immediately followed by "of pay", "expectation(s)", "expected", "desired", or
 * "requirement(s)"; or (d) an adjective (expected/desired/target/required) immediately precedes "rate".
 * Every branch requires "rate" to be adjacent to (not merely present somewhere in the same label as) a
 * pay-shaped word, so an unrelated verb-sense "rate" elsewhere in the sentence never trips it.
 */
const RATE_NOUN_RE = /^\s*\(?rate\)?[:*]?\s*$|\b(?:hourly|daily|day|pay|billing|bill|contract|salary|compensation)\s+rate\b|\brate\s+(?:of\s+pay|expectations?|expected|desired|requirements?)\b|\b(?:expected|desired|target|required)\s+rate\b/i;

/**
 * Outer gate: a label is "compensation-family" -- eligible to be classified at all by
 * classifyCompensationLabel -- when it matches an hourly cue, a base-annual cue, a bare
 * compensation/remuneration/wages/OTE/pay word, the noun-sense "rate" cue (RATE_NOUN_RE -- never a bare
 * \brate\b, which would wrongly gate a verb-sense "Rate your proficiency..." question), the COMPONENT
 * regex (bonus, equity, stock, RSU, relocation-as-benefit, package, total comp, ...), the
 * rate<->expectations proximity pattern, or the expected|desired|target<->compensation-word proximity
 * pattern. A label matching NONE of these never enters classifyCompensationLabel's rules at all -- it
 * falls straight through to the generic three-tier bank matcher exactly like any ordinary screening
 * question ("Willing to relocate?", a DEI statement, an unrelated "insider trading stock policy" mention,
 * "Rate your proficiency with SQL" all fail this gate and are never treated as compensation-family).
 * Exported so every adapter (and the dashboard answer-confirmation path, via appendLearnedLabel) shares one
 * pre-check rather than a private per-caller copy that could silently drift.
 */
export const SALARY_LABEL_RE = new RegExp(
  [
    HOURLY_RE.source,
    BASE_ANNUAL_RE.source,
    '\\bcompensation\\b',
    '\\bremuneration\\b',
    '\\bwages?\\b',
    '\\bOTE\\b',
    '\\bpay\\b',
    RATE_NOUN_RE.source,
    COMPONENT_RE.source,
    RATE_EXPECTATION_PROXIMITY_RE.source,
    EXPECTED_DESIRED_TARGET_PROXIMITY_RE.source,
  ].join('|'),
  'i',
);

/**
 * @typedef {Object} CompensationDescriptor
 * @property {string} [controlType] the field's resolveControl()-style control type
 * @property {number|null} [floor] the configured salary floor (bank.meta.salary_floor, or an
 *   application's own per-application floor override -- see worker.js)
 * @property {boolean} [isRangePair] true when the field descriptor itself reports a paired/grouped
 *   min-max control, regardless of what the label text says
 * @property {boolean} [hasUnitSelector] true when the field descriptor reports an unresolved sibling
 *   unit/currency selector (e.g. Workday's two-step compensation question: a number field plus a sibling
 *   dropdown) that this build does not resolve
 */

/**
 * @typedef {Object} CompensationClassification
 * @property {'not_compensation'|'hourly'|'ambiguous_dual_unit'|'component'|'range'|'unit_selector'|'fill'|'unclassified'} category
 * @property {string|null} reason one of the spec's park reasons, or null for 'not_compensation'/'fill'
 * @property {number|null} value the resolved floor, present only when category === 'fill'
 */

/**
 * Total classification of a screening-question label against the hourly/compensation-component ruling.
 * Every caller that answers a custom screening field (every adapter's answerCustomFields, and
 * appendLearnedLabel below) MUST run this BEFORE the generic three-tier bank matcher / before writing to
 * the learned store -- a learned or alias answer can never fill an hourly, component, range, or
 * unit-selector field.
 *
 * `category: 'not_compensation'` means the label failed the outer gate entirely: the caller proceeds with
 * its normal (non-compensation) matching path, completely unchanged. Every other category means the
 * caller must NOT consult the generic bank matcher for this field at all: fill from `value` (category
 * 'fill' only) or park with `reason` (every other category).
 *
 * Rule order (first match wins), matching the spec exactly except that the HOURLY/dual-unit pair is
 * checked together rather than HOURLY-alone-first: numbering "HOURLY, then ambiguous-dual-unit" only
 * produces the spec's own worked example ("Expected salary (per hour or per year)" -> ambiguous, not
 * hourly) when the more specific dual-cue case is checked before the plain hourly case -- checking them in
 * the other order would let a both-present label misfire as plain hourly before ever reaching rule 2.
 * @param {unknown} label
 * @param {CompensationDescriptor} [descriptor]
 * @returns {CompensationClassification}
 */
export function classifyCompensationLabel(label, descriptor = {}) {
  const text = typeof label === 'string' ? label : '';
  if (!SALARY_LABEL_RE.test(text)) {
    return { category: 'not_compensation', reason: null, value: null };
  }

  const hourlyHit = HOURLY_RE.test(text);
  const annualHit = BASE_ANNUAL_RE.test(text);

  // Rules 1+2.
  if (hourlyHit && annualHit) return { category: 'ambiguous_dual_unit', reason: 'ambiguous_dual_unit_field', value: null };
  if (hourlyHit) return { category: 'hourly', reason: 'hourly_rate_field', value: null };

  // Rule 3: bonus/OTE/equity/stock/RSU/signing-on/relocation-as-benefit/package/total-comp.
  if (COMPONENT_RE.test(text)) return { category: 'component', reason: 'compensation_component_field', value: null };

  // Rule 4: a range wording, or the field descriptor itself reports a paired/grouped (min/max) control --
  // regardless of controlType.
  if (RANGE_RE.test(text) || descriptor.isRangePair) {
    return { category: 'range', reason: 'salary_range_field', value: null };
  }

  // Rule 5: an unresolved sibling unit/currency selector (e.g. Workday's number-field-plus-dropdown shape).
  if (descriptor.hasUnitSelector) {
    return { category: 'unit_selector', reason: 'salary_unit_selector_present', value: null };
  }

  // Rule 6: a plain 'text' control, an unambiguous base-annual cue, and a configured floor.
  if (annualHit && descriptor.controlType === 'text' && typeof descriptor.floor === 'number' && Number.isFinite(descriptor.floor)) {
    return { category: 'fill', reason: null, value: descriptor.floor };
  }

  // Rule 7: anything else compensation-family (a bare "compensation"/"pay"/"rate"/OTE, a non-text
  // control, or an unconfigured floor) parks unclassified rather than falling through to a guess.
  return { category: 'unclassified', reason: 'salary_unclassified', value: null };
}
