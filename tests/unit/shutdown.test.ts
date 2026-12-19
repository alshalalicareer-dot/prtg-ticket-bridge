import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { registerGracefulShutdown, type Closable } from '../../src/shutdown.ts';
import { captureLogger } from '../helpers.ts';

function setup(target: Closable, timeoutMs = 1000) {
  const signals = new EventEmitter();
  const exit = vi.fn<(code: number) => void>();
  registerGracefulShutdown({
    target,
    logger: captureLogger().logger,
    signals,
    signalNames: ['SIGINT', 'SIGTERM'],
    timeoutMs,
    exit,
  });
  return { signals, exit };
}

describe('registerGracefulShutdown', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('closes the target and exits 0 on SIGTERM', async () => {
    const close = vi.fn(() => Promise.resolve());
    const { signals, exit } = setup({ close });

    signals.emit('SIGTERM');
    await vi.runAllTimersAsync();

    expect(close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  });

  it('ignores further signals while shutting down', async () => {
    const close = vi.fn(() => Promise.resolve());
    const { signals, exit } = setup({ close });

    signals.emit('SIGINT');
    signals.emit('SIGTERM');
    await vi.runAllTimersAsync();

    expect(close).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledOnce();
  });

  it('exits 1 when closing fails', async () => {
    const { signals, exit } = setup({ close: () => Promise.reject(new Error('boom')) });

    signals.emit('SIGTERM');
    await vi.runAllTimersAsync();

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });

  it('exits 1 when closing takes longer than the timeout', async () => {
    const { signals, exit } = setup({ close: () => new Promise(() => undefined) }, 500);

    signals.emit('SIGTERM');
    await vi.advanceTimersByTimeAsync(499);
    expect(exit).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(exit).toHaveBeenCalledExactlyOnceWith(1);
  });
});
