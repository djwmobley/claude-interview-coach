// @ts-check
/**
 * Run-time outcomes for the auto-apply run JSON. The run JSON's worker results carry only a status
 * ("needs_human", "failed"); the real park or failure reason lives on the application row and changes
 * afterwards (a parked app can be submitted by hand the next hour). createFinish records the reason onto
 * each entry as `at_run` when the run writes its JSON, so the digest shows the app as it was in that run.
 */

/** @param {unknown} s @param {number} [n] */
export function clip(s, n = 160) {
  const t = typeof s === 'string' ? s.replace(/\s+/g, ' ').trim() : '';
  return t.length > n ? `${t.slice(0, n)}...` : t;
}

/**
 * The result entries of a run JSON, tagged with the path they came from.
 * @param {any} summary
 * @returns {Array<{ entry: any, src: 'applied'|'approved_driver'|'easy_apply' }>}
 */
export function runEntries(summary) {
  if (!summary || typeof summary !== 'object') return [];
  return [
    ...(Array.isArray(summary.applied) ? summary.applied : []).map((/** @type {any} */ entry) => ({ entry, src: /** @type {const} */ ('applied') })),
    ...(Array.isArray(summary.approved_driver?.results) ? summary.approved_driver.results : []).map((/** @type {any} */ entry) => ({ entry, src: /** @type {const} */ ('approved_driver') })),
    ...(Array.isArray(summary.easy_apply?.results) ? summary.easy_apply.results : []).map((/** @type {any} */ entry) => ({ entry, src: /** @type {const} */ ('easy_apply') })),
  ].filter((e) => e.entry && typeof e.entry === 'object');
}

/**
 * The park or failure reason an application row carries right now, or null.
 * @param {{ state?: string, error?: string|null, pending_question?: any }} row
 * @returns {string|null}
 */
export function reasonFromRow(row) {
  if (row.state === 'needs_human' && row.pending_question && typeof row.pending_question === 'object') {
    const pq = row.pending_question;
    const why = [pq.kind, pq.reason].filter((v) => typeof v === 'string' && v).join(': ');
    return why ? clip(why) : (typeof pq.label === 'string' && pq.label ? clip(pq.label) : null);
  }
  if (row.state === 'failed' && row.error) return clip(row.error);
  return null;
}

/**
 * Mutates `summary`: every result entry that names an application gets `at_run: { state, reason }` read from
 * the database now, i.e. as the run leaves it. Never throws on a per-entry basis; a failed read leaves the
 * entry without `at_run` (the digest then labels any database reason "(current)").
 * @param {import('pg').ClientBase} client
 * @param {any} summary
 */
export async function recordRunReasons(client, summary) {
  const entries = runEntries(summary);
  const ids = [...new Set(entries.map((e) => Number(e.entry.applicationId)).filter((n) => Number.isInteger(n) && n > 0))];
  if (ids.length === 0) return;
  const r = await client.query('SELECT id, state, error, pending_question FROM ic_job_applications WHERE id = ANY($1::int[])', [ids]);
  const byId = new Map(r.rows.map((x) => [Number(x.id), x]));
  for (const { entry } of entries) {
    const row = byId.get(Number(entry.applicationId));
    if (row) entry.at_run = { state: String(row.state), reason: reasonFromRow(row) };
  }
}
