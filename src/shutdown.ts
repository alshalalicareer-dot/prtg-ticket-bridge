import type { Logger } from 'pino';

export interface Closable {
  close(): Promise<unknown>;
}

export interface SignalSource {
  once(signal: NodeJS.Signals, listener: () => void): unknown;
}

export interface GracefulShutdownOptions {
  /** What to close on shutdown (the HTTP server; later also the worker and database). */
  readonly target: Closable;
  readonly logger: Logger;
  readonly signals: SignalSource;
  readonly signalNames: readonly NodeJS.Signals[];
  /** Hard limit: exit with code 1 if closing takes longer. */
  readonly timeoutMs: number;
  readonly exit: (code: number) => void;
}

/**
 * On the first signal: stop accepting requests, let in-flight work finish, then exit.
 * Further signals are ignored while shutting down.
 */
export function registerGracefulShutdown(options: GracefulShutdownOptions): void {
  let shuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    options.logger.info({ signal }, 'shutting down');

    const timer = setTimeout(() => {
      options.logger.error({ timeout_ms: options.timeoutMs }, 'shutdown timed out');
      options.exit(1);
    }, options.timeoutMs);
    timer.unref();

    try {
      await options.target.close();
      clearTimeout(timer);
      options.logger.info('shutdown complete');
      options.exit(0);
    } catch (err: unknown) {
      clearTimeout(timer);
      options.logger.error({ err }, 'shutdown failed');
      options.exit(1);
    }
  };

  for (const signal of options.signalNames) {
    options.signals.once(signal, () => {
      void shutdown(signal);
    });
  }
}
