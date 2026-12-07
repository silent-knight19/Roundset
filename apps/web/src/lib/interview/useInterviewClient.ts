import { useMemo } from 'react';
import { useProcessingAccess } from '../../app/ProcessingAuthorityContext';
import { useAuth } from '../../app/AuthContext';
import { createInterviewClient } from './interviewClient';

export function useInterviewClient() {
  const { user, session, getAccessToken, captureFence, isFenceCurrent, refresh } = useAuth();
  const access = useProcessingAccess();
  const scope = (user?.id ?? '') + ':' + (session?.id ?? '');
  const client = useMemo(() => createInterviewClient({ getAccessToken, captureFence, isFenceCurrent, refresh }, { processingAllowed: access.allowed, onPrivacyRejected: access.revoke }),
    [scope, getAccessToken, captureFence, isFenceCurrent, refresh, access.allowed, access.revoke]);
  return { scope, client, access };
}
