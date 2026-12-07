import { InterviewSetup } from '../components/interview/InterviewSetup';
import { useInterviewClient } from '../lib/interview/useInterviewClient';

export function InterviewPage() {
  const { scope, client } = useInterviewClient();
  // No approved provider-specific processing disclosure is available at this baseline.
  // Never infer consent from a local checkbox or the mere existence of an authenticated account.
  return <InterviewSetup key={scope} client={client} processingApproved={false} voiceRuntimeAvailable={import.meta.env.DEV} />;
}
