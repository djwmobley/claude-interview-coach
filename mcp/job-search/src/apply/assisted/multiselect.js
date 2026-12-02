// @ts-check
/**
 * Assisted apply: fill a Workday multiselect search box ("How Did You Hear About Us?") from ONE bank value.
 * Pure orchestration over a driver seam (msQuery, msRows, msClick, msPills), so it is tested with fakes.
 *
 * Total, park is the default. For each ordered candidate (the listing's board first, then the bank value
 * and its ranked fallbacks), each tried once:
 *   1. clear the input and type the candidate;
 *   2. read the result rows; zero rows -> the next candidate;
 *   3. a leaf row whose normalizeText equals a candidate wins (matchCandidates: ordered, exact, two-plus
 *      hits park); else the one category row whose normalizeText equals a candidate is expanded (one level
 *      only) and its leaves are matched the same way; no match there -> the category is collapsed and the
 *      next candidate is tried;
 *   4. the chosen leaf is clicked and the committed pills must be exactly {chosen} (normalizeText).
 * Equality is normalizeText only: no word matching, no second normalizer. Every park carries the visible
 * option labels seen, so the dashboard can offer them.
 */
import { normalizeText, matchCandidates } from '../answers.js';

/**
 * @typedef {{ ok: true, picked: string, rank: number } | { ok: false, reason: string, labels: string[] }} MultiselectResult
 */

/**
 * @param {{ driver: any, ref: string, candidates: Array<{ value: unknown, rank: number }>, key: string }} o
 * @returns {Promise<MultiselectResult>}
 */
export async function fillMultiselect({ driver, ref, candidates, key }) {
  /** @type {Set<string>} */
  const seenLabels = new Set();
  const labels = () => [...seenLabels];
  const park = (/** @type {string} */ reason) => /** @type {MultiselectResult} */ ({ ok: false, reason, labels: labels() });
  const note = (/** @type {Array<{ text: string }>} */ rows) => { for (const r of rows) if (r.text) seenLabels.add(r.text); };

  /** @type {Set<string>} */
  const tried = new Set();
  for (const cand of candidates) {
    const query = String(cand.value ?? '');
    const nq = normalizeText(query);
    if (!nq || tried.has(nq)) continue;
    tried.add(nq);

    const q = await driver.msQuery(ref, query);
    if (!q.ok) return park(q.reason ?? 'query_failed');
    let rr = await driver.msRows(ref);
    if (!rr.ok) return park(rr.reason ?? 'rows_failed');
    if (rr.rows.length === 0) continue;
    note(rr.rows);

    const leaves = (/** @type {Array<{ text: string, kind: string }>} */ rows) => rows.filter((x) => x.kind === 'leaf').map((x) => x.text);
    let m = matchCandidates(candidates, leaves(rr.rows), key);
    if (!m.ok && m.reason === 'multiple_candidates') return park('ambiguous_option');

    /** @type {string|null} */
    let expanded = null;
    if (!m.ok) {
      const cats = rr.rows.filter((/** @type {any} */ x) => x.kind === 'category').map((/** @type {any} */ x) => x.text);
      const mc = matchCandidates(candidates, cats, key);
      if (!mc.ok && mc.reason === 'multiple_candidates') return park('ambiguous_category');
      if (mc.ok) {
        const ex = await driver.msClick(ref, mc.selectedOption, 'category');
        if (!ex.ok) return park(ex.reason ?? 'expand_failed');
        expanded = mc.selectedOption;
        rr = await driver.msRows(ref);
        if (!rr.ok) return park(rr.reason ?? 'rows_failed');
        note(rr.rows);
        m = matchCandidates(candidates, leaves(rr.rows), key);
        if (!m.ok && m.reason === 'multiple_candidates') return park('ambiguous_option');
        if (!m.ok) {
          const back = await driver.msClick(ref, expanded, 'category');
          if (!back.ok) return park(back.reason ?? 'collapse_failed');
          continue;
        }
      }
    }
    if (!m.ok) continue;

    const c = await driver.msClick(ref, m.selectedOption, 'leaf');
    if (!c.ok) return park(c.reason ?? 'click_failed');
    const pr = await driver.msPills(ref);
    if (!pr.ok) return park(pr.reason ?? 'pills_failed');
    const pills = (pr.pills ?? []).map((/** @type {string} */ p) => normalizeText(p));
    if (pills.length !== 1 || pills[0] !== normalizeText(m.selectedOption)) return park(pills.length > 1 ? 'multiselect_extra_pill' : 'readback_mismatch');
    return { ok: true, picked: m.selectedOption, rank: m.rank };
  }
  return park('no_exact_option');
}
