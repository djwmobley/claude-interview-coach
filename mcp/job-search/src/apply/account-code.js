// @ts-check
/**
 * Employer-site account code emails (PR C1): the pure parser. No network, no Gmail, no browser.
 *
 *   siteKey(host)                      last two host labels (three under a two-letter TLD with co/com/net/org/ac/gov/edu)
 *   parseSiteCodeMessage(msg, opts)    one Gmail message to {code}, {link:true} or null (null is the default and means park)
 *   pickCodeMessage(msgs, opts)        the newest message that yields a code; a spent message id is never reused
 *
 * Eligibility (A1 as amended by D1). A message is considered only when at least one holds:
 *   (a) siteKey(From domain) === siteKey(form host);
 *   (b) the subject or body names the form host as a whole hostname (a boundary on both sides, not a substring).
 * There is no company-name rule (listing data can be planted: a fake "Chase" posting must not get a real
 * Chase code typed into an attacker's page), no vendor or sender list and no DKIM check.
 *
 * Code extraction (A2, B1, B3). Subject plus body, whitespace folded; an isolated `ddd ddd` pair joins. For
 * each keyword occurrence the candidates are the first digit run in the next 40 characters and the nearest
 * digit run in the previous 40, each only when no other digit lies between it and the keyword. A run
 * qualifies as (?<![\p{L}\p{N}-]|\d\.)\d{4,8}(?![\p{L}\p{N}-]|\.\d); a 4-digit value 1900-2100 is a year and
 * is rejected. Exactly one DISTINCT candidate is the code; zero or several is null. Alphanumeric codes are
 * null by design.
 */
import { collectBodyParts, headerValue, senderAddress } from './gmail-verify.js';

const SLACK_MS = 2000;
const WINDOW = 40;
const SECOND_LEVEL = new Set(['co', 'com', 'net', 'org', 'ac', 'gov', 'edu']);

/** The run rule from B1: letters, digits, hyphens and decimal points adjacent to the run are excluded. */
const RUN_RE = /(?<![\p{L}\p{N}-]|\d\.)\d{4,8}(?![\p{L}\p{N}-]|\.\d)/uy;
const KEYWORD_RE = /\b(?:security code|passcode|verification|verify|one-time|otp|code)\b/gi;
/** An isolated `ddd ddd` pair: not glued to other digits, not followed by another space and digit group. */
const PAIR_RE = /(?<!\d)(?<!\d )(\d{3}) (\d{3})(?!\d)(?! \d)/g;
const LINK_RE = /https?:\/\/[^\s"'<>]*(?:verify|verification|confirm|activate)[^\s"'<>]*/i;

const NAMED_ENTITIES = /** @type {Record<string, string>} */ ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' });

/**
 * siteKey: lowercase the host and keep its last two labels, or three when the TLD is two letters and the
 * label before it is co, com, net, org, ac, gov or edu.
 * @param {unknown} host
 * @returns {string}
 */
export function siteKey(host) {
  if (typeof host !== 'string') return '';
  const labels = host.trim().toLowerCase().replace(/\.+$/, '').split('.').filter(Boolean);
  if (labels.length <= 2) return labels.join('.');
  const tld = labels[labels.length - 1];
  const take = tld.length === 2 && SECOND_LEVEL.has(labels[labels.length - 2]) ? 3 : 2;
  return labels.slice(-take).join('.');
}

/** @param {string} s */
function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {string} s */
function foldWs(s) {
  return s.replace(/\s+/g, ' ').trim();
}

/** HTML to text: script/style/comment blocks dropped, tags to spaces, entities decoded. @param {string} html */
function htmlToText(html) {
  const stripped = html
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<(script|style)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<[^>]*>/g, ' ');
  return stripped.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    const k = String(e);
    if (k[0] === '#') {
      const n = k[1] === 'x' || k[1] === 'X' ? parseInt(k.slice(2), 16) : parseInt(k.slice(1), 10);
      return Number.isInteger(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : ' ';
    }
    return NAMED_ENTITIES[k.toLowerCase()] ?? m;
  });
}

/**
 * The message body: the text/plain part, or else the HTML as text. Also the raw parts, for link detection.
 * @param {any} msg
 */
function bodyOf(msg) {
  /** @type {{ text: string|null, html: string|null }} */
  const parts = { text: null, html: null };
  collectBodyParts(msg.payload, parts);
  const plain = parts.text && parts.text.trim() ? parts.text : null;
  return { body: plain ?? (parts.html ? htmlToText(parts.html) : ''), parts };
}

/**
 * Try the run rule at `at`; the year rejection lives here.
 * @param {string} text @param {number} at
 * @returns {string|null}
 */
function runAt(text, at) {
  RUN_RE.lastIndex = at;
  const m = RUN_RE.exec(text);
  if (!m || m.index !== at) return null;
  const v = m[0];
  if (v.length === 4 && Number(v) >= 1900 && Number(v) <= 2100) return null;
  return v;
}

/** @param {string} c */
const isDigit = (c) => c >= '0' && c <= '9';

/**
 * Every candidate code in the (already folded) text.
 * @param {string} text
 * @returns {Set<string>}
 */
function candidates(text) {
  const t = text.replace(PAIR_RE, '$1$2');
  /** @type {Set<string>} */
  const out = new Set();
  KEYWORD_RE.lastIndex = 0;
  let m;
  while ((m = KEYWORD_RE.exec(t)) !== null) {
    const start = m.index;
    const end = start + m[0].length;
    // Following: the first digit within 40 characters; the run must qualify from its first digit.
    for (let i = end; i < Math.min(t.length, end + WINDOW); i += 1) {
      if (isDigit(t[i])) {
        const v = runAt(t, i);
        if (v) out.add(v);
        break;
      }
    }
    // Preceding: the nearest digit within 40 characters; the whole run ends there.
    for (let j = start - 1; j >= Math.max(0, start - WINDOW); j -= 1) {
      if (isDigit(t[j])) {
        let k = j;
        while (k > 0 && isDigit(t[k - 1])) k -= 1;
        const v = runAt(t, k);
        if (v && k + v.length === j + 1) out.add(v);
        break;
      }
    }
  }
  return out;
}

/**
 * @typedef {Object} CodeMessageOpts
 * @property {number} sentAfterMs the click that triggered the email
 * @property {string} siteHost the hostname the account form loaded on
 * @property {string} [company] ignored (D1 removed the company-name rule); kept so callers need not change
 * @property {Set<string>|string[]} [spent] Gmail message ids already entered (pickCodeMessage only)
 */

/**
 * One Gmail message to {code}, {link:true} or null. Total: any malformed input is null.
 * @param {any} msg
 * @param {CodeMessageOpts} opts
 * @returns {{ code: string }|{ link: true }|null}
 */
export function parseSiteCodeMessage(msg, opts) {
  try {
    if (!msg || typeof msg !== 'object' || !opts || typeof opts !== 'object') return null;
    const internalDate = Number(msg.internalDate);
    if (!Number.isFinite(internalDate) || !Number.isFinite(opts.sentAfterMs) || internalDate < opts.sentAfterMs - SLACK_MS) return null;

    const subject = headerValue(msg, 'subject');
    const { body, parts } = bodyOf(msg);
    const text = foldWs(`${subject} ${body}`);
    const host = typeof opts.siteHost === 'string' ? opts.siteHost.trim().toLowerCase() : '';
    if (!host) return null;

    const addr = senderAddress(headerValue(msg, 'from'));
    const at = addr.lastIndexOf('@');
    const fromKey = at >= 0 ? siteKey(addr.slice(at + 1).replace(/[>\s]+$/, '')) : '';
    const hostKey = siteKey(host);
    const byDomain = fromKey !== '' && fromKey === hostKey;
    // Rule (b): the host must stand as a whole hostname, so "ase.com" never matches inside "chase.com", "my_ase.com" or "ase.com.evil.io".
    const byHost = new RegExp('(^|[^a-z0-9_-])' + escapeRegExp(host) + '(?![a-z0-9_-]|\\.[a-z0-9])', 'i').test(text);
    // D1: no company-name rule. Listing data can be planted, so a name match could type another service's code.
    if (!byDomain && !byHost) return null;

    const found = candidates(text);
    if (found.size === 1) return { code: [...found][0] };
    if (found.size > 1) return null;
    if (LINK_RE.test(parts.html ?? '') || LINK_RE.test(parts.text ?? '')) return { link: true };
    return null;
  } catch {
    return null;
  }
}

/**
 * The newest message that yields a code wins; a spent id is skipped; with no code anywhere, a link-only
 * message gives {link:true}. The caller adds the returned id to its spent set once the code is typed.
 * @param {any[]} msgs
 * @param {CodeMessageOpts} opts
 * @returns {{ code: string, id: string }|{ link: true, id: string }|null}
 */
export function pickCodeMessage(msgs, opts) {
  if (!Array.isArray(msgs)) return null;
  const spent = new Set(opts && opts.spent ? [...opts.spent] : []);
  const newestFirst = msgs
    .filter((m) => m && typeof m === 'object' && !spent.has(String(m.id)))
    .sort((a, b) => Number(b.internalDate) - Number(a.internalDate));
  /** @type {{ link: true, id: string }|null} */
  let link = null;
  for (const m of newestFirst) {
    const r = parseSiteCodeMessage(m, opts);
    if (r && 'code' in r) return { code: r.code, id: String(m.id) };
    if (r && !link) link = { link: true, id: String(m.id) };
  }
  return link;
}
