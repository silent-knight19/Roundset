import { describe, expect, it, vi } from 'vitest';
import { createCdpCommandChannel } from './p8-cdp-command-channel.mjs';

const frame = value => JSON.stringify(value);
describe('rehearsal serial CDP command channel', () => {
  it('settles only the exact outstanding numeric ID and ignores duplicate responses', async () => {
    const write = vi.fn(), network = vi.fn();
    const channel = createCdpCommandChannel(write, network);
    try {
      const first = channel.send('Target.createTarget');
      expect(JSON.parse(write.mock.calls[0][0])).toEqual({ id: 1, method: 'Target.createTarget', params: {} });
      for (const id of ['1', '__proto__', 'constructor', -1, 0, 2, 1.5, null, {}]) {
        channel.receive(frame({ id, result: { targetId: 'wrong' } }));
      }
      await expect(channel.send('Page.enable')).rejects.toThrow('admission');
      channel.receive(frame({ id: 1, result: { targetId: 'expected' } }));
      await expect(first).resolves.toEqual({ targetId: 'expected' });
      const second = channel.send('Page.enable', {}, 'SESSION-1');
      channel.receive(frame({ id: 1, result: { unexpected: true } }));
      channel.receive(frame({ id: 2, sessionId: 'SESSION-1', result: {} }));
      await expect(second).resolves.toEqual({});
      expect(network).not.toHaveBeenCalled();
    } finally { channel.close(); }
  });
  it('rejects unexpected sessions, remote errors and missing result records', async () => {
    for (const response of [
      { id: 1, sessionId: 'OTHER', result: {} },
      { id: 1, sessionId: 'SESSION-1', error: { message: 'synthetic' } },
      { id: 1, sessionId: 'SESSION-1', result: [] },
      { id: 1, sessionId: 'SESSION-1' },
    ]) {
      const channel = createCdpCommandChannel(vi.fn(), vi.fn());
      try {
        const pending = channel.send('Page.enable', {}, 'SESSION-1');
        const rejected = expect(pending).rejects.toThrow('Invalid Chrome protocol response');
        channel.receive(frame(response));
        await rejected;
      } finally { channel.close(); }
    }
  });
  it('allows only fixed commands and observes network events without dispatching arbitrary methods', async () => {
    const write = vi.fn(), network = vi.fn();
    const channel = createCdpCommandChannel(write, network);
    try {
      await expect(channel.send('constructor')).rejects.toThrow('admission');
      await expect(channel.send('Runtime.evaluate', {}, '../invalid')).rejects.toThrow('admission');
      channel.receive(frame({ method: 'constructor', params: {} }));
      channel.receive(frame({ method: 'Network.requestWillBeSent', params: { request: { url: 'https://example.invalid/' } } }));
      expect(network).toHaveBeenCalledExactlyOnceWith('https://example.invalid/');
      expect(write).not.toHaveBeenCalled();
    } finally { channel.close(); }
  });
  it('fails closed on malformed frames, disconnect and timeout', async () => {
    for (const terminate of [channel => channel.receive('{'), channel => channel.receive('[]'), channel => channel.close()]) {
      const channel = createCdpCommandChannel(vi.fn(), vi.fn());
      const pending = channel.send('Page.enable');
      const rejected = expect(pending).rejects.toThrow('closed');
      terminate(channel);
      await rejected;
      await expect(channel.send('Page.enable')).rejects.toThrow('admission');
    }
    vi.useFakeTimers();
    const channel = createCdpCommandChannel(vi.fn(), vi.fn(), 100);
    try {
      const pending = channel.send('Page.enable');
      const rejected = expect(pending).rejects.toThrow('timed out');
      await vi.advanceTimersByTimeAsync(100);
      await rejected;
      await expect(channel.send('Page.enable')).rejects.toThrow('admission');
    } finally { channel.close(); vi.useRealTimers(); }
  });
});
