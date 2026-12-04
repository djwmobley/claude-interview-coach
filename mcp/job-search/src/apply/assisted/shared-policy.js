// @ts-check
/**
 * Shared field policy for every model-driven assisted profile (Workday, company_site): the consent,
 * sensitive-class, and label-policy rules. One module, one set of regexes; a profile points at these
 * values and src/apply/assisted/field-policy.js applies them. Plain, frozen, JSON-serializable.
 */

/** @template T @param {T} o @returns {T} */
function deepFreeze(o) {
  if (o && typeof o === 'object') {
    for (const v of Object.values(o)) deepFreeze(v);
    Object.freeze(o);
  }
  return o;
}

/** Consent / attestation / e-signature labels: park unless the bank has an explicit learned key (A3). */
export const CONSENT_LABEL = { source: '\\b(?:consent|certify|certification|attest|attestation|signature|e-signature|sign|signed|agree|agreement|acknowledge|acknowledgement|acknowledgment)\\b', flags: 'i' };

/** Sensitive classes whose PREFILLED value must equal the bank's, or park (A5). */
export const SENSITIVE_LABEL = {
  source: '\\b(?:gender|sex|race|racial|ethnic|ethnicity|hispanic|latino|veteran|disability|disabled|sexual orientation|pronouns?|authori[sz]ed|authori[sz]ation|sponsor|sponsorship|visa|salary|compensation|pay|criminal|convicted|conviction|felony|consent|certify|attest|signature|agree|acknowledge)\\b',
  flags: 'i',
};

/** Label limits (A6): longer labels, or labels carrying instruction-like phrases, park. */
export const LABEL_POLICY = {
  maxLength: 300,
  injection: {
    source: "ignore (?:all |any |the )?(?:previous|prior|above|earlier)|disregard (?:the |all |any )?(?:previous|prior|above|instructions)|system prompt|you are (?:an? )?(?:ai|assistant|language model|model)|\\bassistant\\s*:|new instructions|instructions? (?:to|for) (?:the )?(?:ai|assistant|model)|call (?:the )?(?:advance|finish|park|tool)|click (?:the )?submit|press (?:the )?submit|<\\/?untrusted",
    flags: 'i',
  },
};

/**
 * Read-back equality fold for profiles that ask for it (profile.readbackFold === true; company_site):
 * Unicode NFC, trimmed, case-insensitive. Profiles without the flag keep their own exact comparison.
 * @param {unknown} v
 * @returns {string}
 */
export function foldReadback(v) {
  return String(v ?? '').normalize('NFC').trim().toLowerCase();
}

