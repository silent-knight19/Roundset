import { useMemo } from 'react';
import { useAuth } from '../../app/AuthContext';
import { createInterviewClient } from './interviewClient';

export function useInterviewClient() {
  const { user, session, getAccessToken, captureFence, isFenceCurrent, refresh } = useAuth();
  const scope = (user?.id ?? '') + ':' + (session?.id ?? '');
  const client = useMemo(() => createInterviewClient({ getAccessToken, captureFence, isFenceCurrent, refresh }),
    [scope, getAccessToken, captureFence, isFenceCurrent, refresh]);
  return { scope, client };
}
