import { pino, type DestinationStream, type Logger } from 'pino';
import type { LogLevel } from './config.ts';

export const REDACTED = '[REDACTED]';

/** Query/body parameter names whose values are always masked. */
const SENSITIVE_PARAMS = new Set(['token']);

/** Object paths masked by pino before serialisation (key-based redaction). */
export const REDACT_PATHS: readonly string[] = [
  'token',
  '*.token',
  'body.token',
  'query.token',
  'req.body.token',
  'req.query.token',
  'headers.authorization',
  'headers.cookie',
  'req.headers.authorization',
  'req.headers.cookie',
  'apiKey',
  '*.apiKey',
  'tokens',
  '*.tokens',
];

/** Secrets shorter than this are not value-scrubbed, to avoid masking ordinary text. */
const MIN_SCRUB_LENGTH = 8;

/** Replaces the value of sensitive query parameters in a URL path. */
export function redactUrl(url: string): string {
  const queryStart = url.indexOf('?');
  if (queryStart === -1) return url;
  const path = url.slice(0, queryStart);
  const query = url.slice(queryStart + 1);
  const redacted = query
    .split('&')
    .map((pair) => {
      const separator = pair.indexOf('=');
      const rawName = separator === -1 ? pair : pair.slice(0, separator);
      let name = rawName;
      try {
        name = decodeURIComponent(rawName.replace(/\+/g, ' '));
      } catch {
        // Malformed escape: compare on the raw name.
      }
      return SENSITIVE_PARAMS.has(name.toLowerCase()) ? `${rawName}=${REDACTED}` : pair;
    })
    .join('&');
  return `${path}?${redacted}`;
}

/**
 * Builds a function that removes every known secret value from a serialised log line.
 * Defence in depth: catches secrets that appear in free text such as error messages.
 */
export function createScrubber(secrets: readonly string[]): (line: string) => string {
  const variants = new Set<string>();
  for (const secret of secrets) {
    if (secret.length < MIN_SCRUB_LENGTH) continue;
    variants.add(secret);
    variants.add(encodeURIComponent(secret));
    variants.add(JSON.stringify(secret).slice(1, -1));
  }
  // Longest first, so a variant is never partially replaced by a shorter one.
  const ordered = [...variants].sort((a, b) => b.length - a.length);
  return (line) => ordered.reduce((out, secret) => out.split(secret).join(REDACTED), line);
}

interface SerializableRequest {
  readonly id?: unknown;
  readonly method?: unknown;
  readonly url?: unknown;
  readonly ip?: unknown;
}

interface SerializableReply {
  readonly statusCode?: unknown;
}

export interface LoggerOptions {
  readonly level: LogLevel;
  /** Secret values to scrub from every log line. */
  readonly secrets: readonly string[];
  /** Output stream; defaults to stdout. Tests pass a capturing stream. */
  readonly destination?: DestinationStream;
}

/** Structured JSON logger with key-based and value-based secret redaction. */
export function createLogger(options: LoggerOptions): Logger {
  const scrub = createScrubber(options.secrets);
  return pino(
    {
      level: options.level,
      base: { service: 'prtg-ticket-bridge' },
      messageKey: 'message',
      timestamp: pino.stdTimeFunctions.isoTime,
      formatters: { level: (label) => ({ level: label }) },
      redact: { paths: [...REDACT_PATHS], censor: REDACTED },
      serializers: {
        err: pino.stdSerializers.err,
        req: (req: SerializableRequest) => ({
          method: req.method,
          url: typeof req.url === 'string' ? redactUrl(req.url) : undefined,
          remote_address: req.ip,
        }),
        res: (res: SerializableReply) => ({ status_code: res.statusCode }),
      },
      hooks: { streamWrite: scrub },
    },
    options.destination ?? pino.destination({ dest: 1, sync: true }),
  );
}
