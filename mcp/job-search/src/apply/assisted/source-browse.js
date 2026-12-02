// @ts-check
/**
 * Assisted apply: the Workday "How Did You Hear About Us?" source multiselect, BROWSED (never searched).
 * Pure orchestration over a driver seam (msSrcOpen, msSrcRows, msSrcClick, msSrcPills, msSrcRemovePills).
 *
 * Choose the job board first, then the leaf:
 *   1. open the list; read the top-level rows;
 *   2. exactly one category whose normalizeText is in the closed alias list, else park;
 *   3. click it. It normally expands; a pill appearing means it was SELECTED, so the pill is removed,
 *      zero pills verified, and the field parks (category_selected);
 *   4. among the leaves, exactly one whose normalizeText equals the listing board, or whose text after the
 *      LAST " - " does ("Posting Site - Indeed"); zero or several park. The category is already fixed, so no
 *      cross-category risk;
 *   5. click the leaf; the pills must be exactly {leaf label}, else remove them, verify zero, and park.
 * Every park carries the visible labels seen (the caller caps them), so the dashboard can offer them.
 */
import { normalizeText } from '../answers.js';

/**
 * @typedef {{ ok: true, picked: string, rank: number } | { ok: false, reason: string, labels: string[] }} SourceBrowseResult
 */

/**
 * @param {{ driver: any, ref: string, candidates?: readonly string[], board?: string|null, aliases: readonly string[] }} o
 *   candidates: ranked leaf texts (the listing's board first, then the bank value and its fallbacks in order);
 *   the first candidate with exactly one matching leaf is clicked; two leaves for one candidate park.
 *   board: a one-candidate shorthand.
 * @returns {Promise<SourceBrowseResult>}
 */
export async function fillSourceBrowse({ driver, ref, candidates, board = null, aliases }) {
  const ranked = (candidates ?? (board ? [board] : [])).map((c) => normalizeText(c)).filter((c, i, a) => c && a.indexOf(c) === i);
  /** @type {Set<string>} */
  const seen = new Set();
  const park = (/** @type {string} */ reason) => /** @type {SourceBrowseResult} */ ({ ok: false, reason, labels: [...seen] });
  const note = (/** @type {Array<{ text: string }>} */ rows) => { for (const r of rows) if (r.text) seen.add(r.text); };
  const clean = async (/** @type {string} */ reason) => {
    const rm = await driver.msSrcRemovePills(ref);
    return park(rm.ok ? reason : 'pill_cleanup_failed');
  };

  const opened = await driver.msSrcOpen(ref);
  if (!opened.ok) return park(opened.reason ?? 'open_failed');
  const top = await driver.msSrcRows(ref);
  if (!top.ok) return park(top.reason ?? 'rows_failed');
  note(top.rows);
  if ((top.pills ?? []).length > 0) return park('prefilled_pill');

  const allowed = new Set(aliases.map((a) => normalizeText(a)));
  const cats = top.rows.filter((/** @type {any} */ r) => r.kind === 'category' && allowed.has(normalizeText(r.text)));
  if (cats.length === 0) return park('no_job_board_category');
  if (cats.length > 1) return park('ambiguous_category');
  const cat = cats[0].text;

  const ex = await driver.msSrcClick(ref, cat, 'category');
  if (!ex.ok) return park(ex.reason ?? 'expand_failed');
  const afterCat = await driver.msSrcPills(ref);
  if (!afterCat.ok) return park(afterCat.reason ?? 'pills_failed');
  if ((afterCat.pills ?? []).length > 0) return clean('category_selected');

  // The click can land before the list re-renders: read the leaves only once the category is expanded.
  const exp = await driver.msSrcAwaitExpanded(ref, top.rows);
  note(exp.rows ?? []);
  if (!exp.ok) return park(exp.reason ?? 'category_not_expanded');

  const inner = await driver.msSrcRows(ref);
  if (!inner.ok) return park(inner.reason ?? 'rows_failed');
  const leaves = inner.rows.filter((/** @type {any} */ r) => r.kind === 'leaf');
  note(leaves);

  /** @type {any[]} */
  let hits = [];
  let rank = 1;
  for (let i = 0; i < ranked.length; i++) {
    const nb = ranked[i];
    const h = leaves.filter((/** @type {any} */ r) => {
      const t = String(r.text);
      const j = t.lastIndexOf(' - ');
      return normalizeText(t) === nb || (j >= 0 && normalizeText(t.slice(j + 3)) === nb);
    });
    if (h.length > 1) return park('ambiguous_option');
    if (h.length === 1) { hits = h; rank = i + 1; break; }
  }
  if (hits.length === 0) return park('no_exact_option');
  const leaf = hits[0].text;

  const c = await driver.msSrcClick(ref, leaf, 'leaf');
  if (!c.ok) return park(c.reason ?? 'click_failed');
  const pr = await driver.msSrcPills(ref, 30);
  if (!pr.ok) return park(pr.reason ?? 'pills_failed');
  const pills = (pr.pills ?? []).map((/** @type {string} */ p) => normalizeText(p));
  if (pills.length === 0) return park('readback_mismatch');
  if (pills.length !== 1 || pills[0] !== normalizeText(leaf)) return clean('multiselect_extra_pill');
  return { ok: true, picked: leaf, rank };
}
