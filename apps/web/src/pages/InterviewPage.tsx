import { InterviewSetup } from '../components/interview/InterviewSetup';
import { useInterviewClient } from '../lib/interview/useInterviewClient';

export function InterviewPage() {
  const { scope, client, access } = useInterviewClient();
  return <InterviewSetup key={scope} client={client} processingApproved={access.allowed('interview')} voiceRuntimeAvailable={access.allowed('voice') && !!access.loadVoiceRuntime} />;
}
