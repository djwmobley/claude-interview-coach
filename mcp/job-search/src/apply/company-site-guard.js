/**
 * company_site admission for the apply worker's top-level guardUrl call.
 *
 * company_site hosts are arbitrary employer careers hosts, so they are never in the URL registry. For one
 * guard call only, the host gateApplyUrl classifies as company_site is admitted through a throwaway
 * registry entry. Scheme, port, host-name, DNS resolution and private-address checks in guardUrl still run.
 * Nothing is persisted and the global registry is not modified.
 */
import { gateApplyUrl } from './apply-target.js';
import { guardUrl } from '../core/urlguard.js';

/**
 * @param {{ apply_url: string, ats_type: string }} app
 * @param {import('../core/urlguard.js').Registry} registry
 * @param {{ source: string, lookup?: import('../core/urlguard.js').Lookup }} opts
 * @returns {Promise<{ guarded: { url: URL, source: string } } | { parked: { outcome: 'needs_human', pendingQuestion: { kind: string, label: string } } }>}
 */
export async function guardApplyTarget(app, registry, opts) {
  if (app.ats_type !== 'company_site') {
    return { guarded: await guardUrl(app.apply_url, registry, opts) };
  }
  const trimmed = typeof app.apply_url === 'string' ? app.apply_url.trim() : app.apply_url;
  const gate = gateApplyUrl(trimmed);
  if (gate.verdict !== 'target' || gate.ats !== 'company_site') {
    const why = gate.verdict === 'unresolved' ? gate.reason : gate.verdict === 'target' ? `classified ${gate.ats}` : gate.verdict;
    return { parked: { outcome: 'needs_human', pendingQuestion: { kind: 'unrecognized_page', label: `The company site URL is no longer a submittable company page (${why}); apply by hand.` } } };
  }
  const host = new URL(trimmed).hostname.toLowerCase().replace(/\.$/, '');
  const admitted = { entries: [...registry.entries, { source: 'company_site', domains: [host], pathPatterns: [/./] }], httpAllowedHosts: registry.httpAllowedHosts };
  return { guarded: await guardUrl(trimmed, admitted, { ...opts, source: 'company_site' }) };
}
