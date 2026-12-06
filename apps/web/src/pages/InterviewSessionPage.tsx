import { useParams } from 'react-router-dom';
import { InterviewResourceIdSchema } from '@roundset/contracts';
import { useInterviewClient } from '../lib/interview/useInterviewClient';
import { InterviewSession } from '../components/interview/InterviewSession';
import { Notice } from '../components/interview/CandidateUi';
export function InterviewSessionPage() {
  const { id } = useParams();
  const { client, scope } = useInterviewClient();
  const parsed = InterviewResourceIdSchema.safeParse(id);
  if (!parsed.success) return <Notice error>Invalid interview reference.</Notice>;
  return <InterviewSession key={scope + ':' + parsed.data} client={client} id={parsed.data} processingApproved={false} />;
}
