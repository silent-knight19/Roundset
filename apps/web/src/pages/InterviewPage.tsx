import { lazy, Suspense, useState } from 'react';
import { InterviewSetup } from '../components/interview/InterviewSetup';
import { useInterviewClient } from '../lib/interview/useInterviewClient';

const PersonalizationWorkspaceCandidate = lazy(() =>
  import('../components/interview/PersonalizationWorkspaceCandidate').then((m) => ({
    default: m.PersonalizationWorkspaceCandidate,
  })),
);

export function InterviewPage() {
  const { scope, client, access } = useInterviewClient();
  const [showPersonalization, setShowPersonalization] = useState(false);
  const approved = access.allowed('interview');

  return (
    <div className="space-y-6">
      <InterviewSetup
        key={scope}
        client={client}
        processingApproved={approved}
        voiceRuntimeAvailable={access.allowed('voice') && !!access.loadVoiceRuntime}
      />
      {approved && (
        <div className="mx-auto max-w-5xl">
          <button
            type="button"
            onClick={() => setShowPersonalization((v) => !v)}
            className="text-sm font-medium text-blue-700 hover:underline cursor-pointer"
          >
            {showPersonalization
              ? 'Hide Resume, JD & GitHub Personalization'
              : 'Personalize with Resume (PDF/DOCX), Job Description or GitHub Repo (Premium)'}
          </button>
          {showPersonalization && (
            <div className="mt-4">
              <Suspense fallback={<p className="text-sm text-slate-500">Loading personalization tools…</p>}>
                <PersonalizationWorkspaceCandidate client={client} active={approved} />
              </Suspense>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
