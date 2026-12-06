// @ts-check
/**
 * Worker-side builders for the employer-site account step (PR C2, A8 and B7). Both are pure over injected
 * stores, so they are tested without a database, a credential store or Gmail.
 *
 *   makeCredentialsFor(store)   ctx.credentialsFor(formHost): the credential surface keyed by the host the
 *                               account form LOADED on (never the tenant host the run started on). Throws
 *                               VALIDATION for an IP, a host with a port, or anything credentialTarget refuses.
 *   makeGmailCodeFor({ listMessages })
 *                               ctx.gmailCodeFor(formHost, sentAfterMs): recent full messages, no sender
 *                               filter. Never throws and never carries message text in a reason.
 */
import net from 'node:net';
import { credentialTarget } from '../core/credentials.js';
import { JobSearchError } from '../core/errors.js';

/**
 * @typedef {Object} CredentialStore
 * @property {(host: string) => Promise<{ username: string, password: string }|null>} read
 * @property {(host: string, username: string, password: string) => Promise<void>} write
 * @property {(host: string) => Promise<unknown>} [delete]
 * @property {() => string} generatePassword
 */

/** @param {CredentialStore} store */
export function makeCredentialsFor(store) {
  return (/** @type {unknown} */ formHost) => {
    const host = typeof formHost === 'string' ? formHost.trim().toLowerCase() : '';
    if (!host || net.isIP(host) !== 0 || host.includes(':') || host.startsWith('[')) {
      throw new JobSearchError('VALIDATION', 'credential host must be a bare hostname', { details: { host: host.slice(0, 100) } });
    }
    const target = credentialTarget(host);
    const del = store.delete;
    return {
      host,
      target,
      read: () => store.read(host),
      write: (/** @type {string} */ username, /** @type {string} */ password) => store.write(host, username, password),
      delete: typeof del === 'function' ? () => del(host) : null,
      generatePassword: store.generatePassword,
    };
  };
}

/**
 * @param {{ listMessages: (o: { sentAfterMs: number }) => Promise<{ ok: true, messages: any[] } | { ok: false, reason: string }> }} deps
 */
export function makeGmailCodeFor(deps) {
  return async (/** @type {string} */ _formHost, /** @type {number} */ sentAfterMs) => {
    try {
      return await deps.listMessages({ sentAfterMs });
    } catch {
      return /** @type {const} */ ({ ok: false, reason: 'gmail_error' });
    }
  };
}
