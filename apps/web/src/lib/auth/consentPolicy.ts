/** Owner-approved immutable policy text keyed to the exact metadata pair.
 * Intentionally empty: baseline contains no approved policy text.
 * Populate only after explicit owner approval. */
const approvedPolicies: ReadonlyArray<{ policyId: string; version: string; text: string }> = [];

export function approvedConsentText(policyId: string, version: string): string | null {
  const policy = approvedPolicies.find(item => item.policyId === policyId && item.version === version);
  return policy?.text.trim() ? policy.text : null;
}
