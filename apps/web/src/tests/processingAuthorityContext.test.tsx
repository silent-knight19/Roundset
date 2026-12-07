// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import type { ProcessingAuthority, ProcessingProjection } from '../lib/interview/processingAuthority';
import { ProcessingAuthorityProvider, useProcessingAccess } from '../app/ProcessingAuthorityContext';

const auth = vi.hoisted(() => ({ status: 'authenticated', user: {id:'owner'}, session: {id:'session'}, getAccessToken: () => 'fixture', captureFence: () => ({generation:0,boundary:'fixture'}), isFenceCurrent: vi.fn(() => true) }));
vi.mock('../app/AuthContext', () => ({ useAuth: () => auth }));
// Only the exact synthetic policy is approved inside this fixture. The actual
// validator still executes; production's immutable policy registry stays empty.
vi.mock('../lib/interview/processingAuthority', async importOriginal => {
  const actual = await importOriginal<typeof import('../lib/interview/processingAuthority')>();
  return {...actual, validateProcessingLease: (...args: Parameters<typeof actual.validateProcessingLease>) =>
    actual.validateProcessingLease(args[0],args[1],args[2], (id,version) => id==='fixture-policy' && version==='1' ? 'Synthetic approved policy' : null) };
});
const projection: ProcessingProjection = {version:1,userId:'owner',sessionId:'session',serverNow:'2026-12-07T00:00:00.000Z',validUntil:'2026-12-07T00:00:30.000Z',policyId:'fixture-policy',policyVersion:'1',consent:{policyId:'fixture-policy',policyVersion:'1',accepted:true},availability:{interview:true,evaluation:false,browserSpeechRecognition:true}};
function Probe() {
  const access = useProcessingAccess();
  return <div>{access.allowed('interview') ? 'Interview allowed' : 'Interview denied'} · {access.allowed('evaluation') ? 'Evaluation allowed' : 'Evaluation denied'}</div>;
}
afterEach(() => { cleanup(); auth.isFenceCurrent.mockReturnValue(true); vi.useRealTimers(); });
describe('scoped processing authority lifecycle', () => {
  it('fails closed with no adapter, then ignores a late old-source read', async () => {
    const {rerender}=render(<ProcessingAuthorityProvider><Probe/></ProcessingAuthorityProvider>);
    expect(screen.getByText(/Interview denied/)).toBeTruthy();
    let resolve!: (value:unknown)=>void;
    const source:ProcessingAuthority={read:()=>new Promise(r=>{resolve=r;})};
    rerender(<ProcessingAuthorityProvider source={source}><Probe/></ProcessingAuthorityProvider>);
    await waitFor(()=>expect(resolve).toBeDefined());
    const next:ProcessingAuthority={read:async()=>null};
    rerender(<ProcessingAuthorityProvider source={next}><Probe/></ProcessingAuthorityProvider>);
    await act(async()=>resolve(projection));
    expect(screen.getByText(/Interview denied/)).toBeTruthy();
  });
  it('revokes current access on invalidation and ignores the stale in-flight response', async () => {
    let invalidate!:()=>void;
    let resolve!: (value:unknown)=>void;
    const read=vi.fn<ProcessingAuthority['read']>().mockResolvedValueOnce(projection).mockReturnValueOnce(new Promise(r=>{resolve=r;})).mockResolvedValue(null);
    const source:ProcessingAuthority={read,subscribe:callback=>{invalidate=callback;return()=>undefined;}};
    render(<ProcessingAuthorityProvider source={source}><Probe/></ProcessingAuthorityProvider>);
    await screen.findByText(/Interview allowed/);
    expect(screen.getByText(/Evaluation denied/)).toBeTruthy();
    act(()=>invalidate());
    expect(screen.getByText(/Interview denied/)).toBeTruthy();
    act(()=>invalidate());
    await act(async()=>resolve(projection));
    expect(screen.getByText(/Interview denied/)).toBeTruthy();
  });
  it('denies a grant immediately when the authentication fence changes', async () => {
    const source:ProcessingAuthority={read:async()=>projection};
    const {rerender}=render(<ProcessingAuthorityProvider source={source}><Probe/></ProcessingAuthorityProvider>);
    await screen.findByText(/Interview allowed/);
    auth.isFenceCurrent.mockReturnValue(false);
    rerender(<ProcessingAuthorityProvider source={source}><Probe/></ProcessingAuthorityProvider>);
    expect(screen.getByText(/Interview denied/)).toBeTruthy();
  });
});
