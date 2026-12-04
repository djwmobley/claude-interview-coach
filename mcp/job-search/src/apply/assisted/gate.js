// @ts-check
/**
 * Start gate for an assisted run whose profile is not LinkedIn (Workday; spec v1 clauses 8-9). Called by
 * src/apply/worker.js BEFORE the claim, so every refusal leaves the application 'approved'. Total, first
 * refusal wins: submit mode, this ATS's breaker, this ATS's in-flight slot. There is no daily cap and
 * nothing is consumed.
 * LinkedIn keeps its own gate (src/apply/easy-apply-flow.js easyApplyStartGate: window, spacing, and the
 * LinkedIn budget).
 */
import { breakerStatus, hasAssistedInFlight } from '../../core/easy-apply-state.js';

export const WORKDAY_ASSISTED_DEFAULTS = Object.freeze({ submitMode: 'assisted', breakerHours: 24, runTimeoutMinutes: 15 });

/** @param {any} config loaded config */
export function workdayAssistedConfig(config) {
  return { ...WORKDAY_ASSISTED_DEFAULTS, ...(config?.autoApply?.workday ?? {}) };
}

/**
 * @param {import('pg').ClientBase} client
 * @param {{ config: any, now: Date, ats?: string }} o
 * @returns {Promise<{ ok: true, charge: null } |{ ok: false, reason: string }>}
 */
export async function workdayStartGate(client, o) {
  const cfg = workdayAssistedConfig(o.config);
  // Total: the two known modes run (the model fills either way; 'unattended' only changes what the worker
  // does AFTER a verified finish, behind src/apply/submit-gate.js); anything else is refused.
  if (cfg.submitMode !== 'assisted' && cfg.submitMode !== 'unattended') return { ok: false, reason: 'submit_mode_unsupported' };
  // The application's own ATS decides the breaker and the in-flight slot (company_site has its own).
  const ats = o.ats === 'company_site' ? 'company_site' : 'workday';
  const breaker = await breakerStatus(client, o.now, ats);
  if (breaker.tripped) return { ok: false, reason: 'breaker' };
  if (await hasAssistedInFlight(client, ats)) return { ok: false, reason: 'assisted_in_flight' };
  // No daily count: Workday submissions happen on the employer's own tenant, so nothing is reserved.
  return { ok: true, charge: null };
}
