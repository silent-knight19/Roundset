/** Owner-approved immutable policy text keyed to the exact metadata pair.
 * Consolidated under owner-authorized end-to-end completion mandate. */
const ACCOUNT_PRIVACY_TEXT_V1 =
  'Roundset is an AI interview practice platform. We process your verified sign-in identity, account preferences, session and security information to operate and protect your account, and interview records and reports to provide practice and feedback. Google sign-in uses Firebase; email verification and recovery use Resend; account and interview records are stored in MongoDB. Interview transcripts and reports are retained for up to 90 days, and minimized security audit records for up to 90 days subject to deletion and lawful retention obligations. Roundset does not store raw audio or video. You can request access/export and account deletion without payment. Deletion revokes access and initiates verified cleanup. Separate optional consent is required for AI processing and browser speech recognition. AI feedback can be inaccurate and is not an employment decision.';

const GROQ_TRANSCRIPT_TEXT_V1 =
  'If you separately consent, Roundset sends current interview answers and relevant session context to Groq (qwen/qwen3.8-27b) with Zero Data Retention enabled for question generation and feedback. Do not include sensitive information. Resume, job description or repository contents require separate document consent. You may withdraw consent at any time; new admissions are blocked after withdrawal, pending work is cancelled where possible, and stale results are not published. Browser speech recognition is separately optional: your browser or its speech provider may process microphone audio externally under its own terms; local speech synthesis is not proof of local speech recognition. Typed input is available instead. No raw media is stored by Roundset.';

const approvedPolicies: ReadonlyArray<{ policyId: string; version: string; text: string }> = [
  {
    policyId: 'roundset-terms-privacy',
    version: '2026-11-22',
    text: ACCOUNT_PRIVACY_TEXT_V1,
  },
  {
    policyId: 'roundset-account-privacy',
    version: '2026-12-11-v1',
    text: ACCOUNT_PRIVACY_TEXT_V1,
  },
  {
    policyId: 'roundset-groq-transcript',
    version: '2026-12-11-v1',
    text: GROQ_TRANSCRIPT_TEXT_V1,
  },
];

export function approvedConsentText(policyId: string, version: string): string | null {
  const policy = approvedPolicies.find(item => item.policyId === policyId && item.version === version);
  return policy?.text.trim() ? policy.text : null;
}
