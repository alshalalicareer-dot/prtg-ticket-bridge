import { Writable } from 'node:stream';
import type { Logger } from 'pino';
import { createLogger } from '../src/logger.ts';

export const TEST_TOKEN = 'test-token-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const TEST_TOKEN_NEXT = 'test-token-BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
export const TEST_API_KEY = 'test-api-key-CCCCCCCCCCCC';

/** A complete, valid environment. Override or delete keys per test. */
export function validEnv(): Record<string, string | undefined> {
  return {
    BRIDGE_TOKEN: TEST_TOKEN,
    BRIDGE_ALLOWED_IPS: '10.0.0.5',
    BRIDGE_DB_PATH: './data/test.db',
    BRIDGE_PRTG_BASE_URL: 'https://prtg.example.local/',
    BRIDGE_TICKETING_BASE_URL: 'https://tickets.example.local/api/',
    BRIDGE_TICKETING_API_KEY: TEST_API_KEY,
    BRIDGE_TICKETING_QUEUE: 'NETWORK',
  };
}

export interface CapturedLogger {
  readonly logger: Logger;
  /** Raw output, exactly as it would be written to stdout. */
  readonly output: () => string;
  /** Parsed JSON log lines. */
  readonly lines: () => Record<string, unknown>[];
}

/** A real logger (same redaction as production) writing to memory. */
export function captureLogger(
  secrets: readonly string[] = [TEST_TOKEN, TEST_API_KEY],
): CapturedLogger {
  const chunks: string[] = [];
  const destination = new Writable({
    write(chunk: Buffer | string, _encoding, callback) {
      chunks.push(chunk.toString());
      callback();
    },
  });
  const logger = createLogger({ level: 'trace', secrets, destination });
  const output = (): string => chunks.join('');
  const lines = (): Record<string, unknown>[] =>
    output()
      .split('\n')
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
  return { logger, output, lines };
}
