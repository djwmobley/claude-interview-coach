// @ts-check
/**
 * The shared URL identity, in its own leaf module (imports only normalize.js) so the exclusion gate can use
 * it without pulling ready-link.js's apply and mail imports into the draft code's import graph.
 * ready-link.js re-exports it unchanged.
 */
import { normalizeUrl } from './normalize.js';

/**
 * Shared URL identity (scheme dropped). Null for anything that does not parse as http(s).
 * @param {unknown} input
 * @returns {string|null}
 */
export function normalizeTargetKey(input) {
  if (typeof input !== 'string' || !input.trim()) return null;
  const n = normalizeUrl(input.trim());
  if (!n.url_normalized) {
    try {
      const u = new URL(input.trim());
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
      const host = u.hostname.toLowerCase().replace(/^www\./, '');
      return `${host}${u.pathname.toLowerCase().replace(/\/+$/, '')}`;
    } catch {
      return null;
    }
  }
  return n.url_normalized.replace(/^https?:\/\//i, '').replace(/^www\./, '').toLowerCase();
}
