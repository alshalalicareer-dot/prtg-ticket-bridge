import { isIP } from 'node:net';
import { z } from 'zod';

/** Minimum length of the shared PRTG token (see docs/runbook.md). */
export const MIN_TOKEN_LENGTH = 32;

const LOG_LEVELS = ['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'] as const;
export type LogLevel = (typeof LOG_LEVELS)[number];

export interface Config {
  readonly server: {
    readonly host: string;
    readonly port: number;
    /** IP of the reverse proxy; only then is X-Forwarded-For trusted. */
    readonly trustedProxy: string | null;
  };
  readonly security: {
    /** Accepted shared tokens: current first, then the rotation token if set. */
    readonly tokens: readonly string[];
    readonly allowedIps: readonly string[];
  };
  readonly db: { readonly path: string };
  readonly processing: {
    readonly debounceSeconds: number;
    readonly workerMaxAttempts: number;
    readonly queueStaleSeconds: number;
    readonly eventRetentionDays: number;
  };
  readonly log: { readonly level: LogLevel };
  readonly prtg: { readonly baseUrl: string };
  readonly ticketing: {
    readonly baseUrl: string;
    readonly apiKey: string;
    readonly queue: string;
    readonly timeoutMs: number;
  };
  /** Routing fields for new tickets. Placeholder defaults until the ticketing team decides. */
  readonly ticket: {
    readonly priority: string;
    readonly category: string;
    readonly assignmentGroup: string;
  };
}

/** Raised when the environment is invalid. The message names variables, never their values. */
export class ConfigError extends Error {
  readonly issues: readonly string[];

  constructor(issues: readonly string[]) {
    super(`Invalid configuration:\n${issues.map((issue) => `  - ${issue}`).join('\n')}`);
    this.name = 'ConfigError';
    this.issues = issues;
  }
}

function isIpOrCidr(value: string): boolean {
  const parts = value.split('/');
  if (parts.length > 2) return false;
  const [address, prefix] = parts;
  if (address === undefined) return false;
  const family = isIP(address);
  if (family === 0) return false;
  if (prefix === undefined) return true;
  if (!/^\d{1,3}$/.test(prefix)) return false;
  return Number(prefix) <= (family === 4 ? 32 : 128);
}

function hasProtocol(value: string, protocols: readonly string[]): boolean {
  try {
    return protocols.includes(new URL(value).protocol);
  } catch {
    return false;
  }
}

/** Plain http to this machine only: lets the dev mock ticketing server work without TLS. */
function isLoopbackHttp(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  } catch {
    return false;
  }
}

const text = z.string().trim().min(1, 'is required');

const integer = (min: number, max: number, fallback: number) =>
  z.coerce
    .number({ error: 'must be a whole number' })
    .int('must be a whole number')
    .min(min, `must be at least ${String(min)}`)
    .max(max, `must be at most ${String(max)}`)
    .default(fallback);

const token = z
  .string()
  .min(MIN_TOKEN_LENGTH, `must be at least ${String(MIN_TOKEN_LENGTH)} characters`);

const envSchema = z
  .object({
    BRIDGE_TOKEN: token,
    BRIDGE_TOKEN_NEXT: token.optional(),
    BRIDGE_ALLOWED_IPS: text
      .transform((value) =>
        value
          .split(',')
          .map((entry) => entry.trim())
          .filter((entry) => entry.length > 0),
      )
      .refine((list) => list.length > 0, 'must list at least one IP or CIDR')
      .refine((list) => list.every(isIpOrCidr), 'must be a comma-separated list of IPs or CIDRs'),
    BRIDGE_TRUSTED_PROXY: text.refine((v) => isIP(v) !== 0, 'must be an IP address').optional(),
    BRIDGE_HOST: text.refine((v) => isIP(v) !== 0, 'must be an IP address').default('127.0.0.1'),
    BRIDGE_PORT: integer(1, 65535, 8080),
    BRIDGE_DB_PATH: text,
    BRIDGE_DEBOUNCE_SECONDS: integer(0, 86_400, 120),
    BRIDGE_WORKER_MAX_ATTEMPTS: integer(1, 100, 12),
    BRIDGE_QUEUE_STALE_SECONDS: integer(30, 86_400, 600),
    BRIDGE_EVENT_RETENTION_DAYS: integer(1, 3650, 30),
    BRIDGE_LOG_LEVEL: z
      .enum(LOG_LEVELS, { error: 'must be one of fatal, error, warn, info, debug, trace, silent' })
      .default('info'),
    BRIDGE_PRTG_BASE_URL: text.refine(
      (v) => hasProtocol(v, ['http:', 'https:']),
      'must be an http(s) URL',
    ),
    BRIDGE_TICKETING_BASE_URL: text.refine(
      (v) => hasProtocol(v, ['https:']) || isLoopbackHttp(v),
      'must be an https URL (plain http is allowed only for localhost, for development)',
    ),
    BRIDGE_TICKETING_API_KEY: text,
    BRIDGE_TICKETING_QUEUE: text,
    BRIDGE_TICKETING_TIMEOUT_MS: integer(1000, 60_000, 10_000),
    BRIDGE_TICKET_PRIORITY: text.default('High'),
    BRIDGE_TICKET_CATEGORY: text.default('Network'),
    BRIDGE_TICKET_ASSIGNMENT_GROUP: text.default('Network Operations'),
  })
  .refine((env) => env.BRIDGE_TOKEN_NEXT !== env.BRIDGE_TOKEN, {
    path: ['BRIDGE_TOKEN_NEXT'],
    error: 'must differ from BRIDGE_TOKEN',
  });

const stripTrailingSlash = (url: string): string => url.replace(/\/+$/, '');

/**
 * Reads and validates BRIDGE_* variables. Empty values count as unset.
 * Throws ConfigError listing every problem at once.
 */
export function loadConfig(env: Readonly<Record<string, string | undefined>>): Config {
  const relevant: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.startsWith('BRIDGE_') && value !== undefined && value.trim() !== '') {
      relevant[key] = value;
    }
  }

  const result = envSchema.safeParse(relevant);
  if (!result.success) {
    const issues = result.error.issues.map((issue) => {
      const name = issue.path.join('.');
      const message = name in relevant ? issue.message : 'is required';
      return `${name}: ${message}`;
    });
    throw new ConfigError(issues);
  }

  const e = result.data;
  const tokens =
    e.BRIDGE_TOKEN_NEXT === undefined ? [e.BRIDGE_TOKEN] : [e.BRIDGE_TOKEN, e.BRIDGE_TOKEN_NEXT];

  const config: Config = {
    server: {
      host: e.BRIDGE_HOST,
      port: e.BRIDGE_PORT,
      trustedProxy: e.BRIDGE_TRUSTED_PROXY ?? null,
    },
    security: { tokens, allowedIps: e.BRIDGE_ALLOWED_IPS },
    db: { path: e.BRIDGE_DB_PATH },
    processing: {
      debounceSeconds: e.BRIDGE_DEBOUNCE_SECONDS,
      workerMaxAttempts: e.BRIDGE_WORKER_MAX_ATTEMPTS,
      queueStaleSeconds: e.BRIDGE_QUEUE_STALE_SECONDS,
      eventRetentionDays: e.BRIDGE_EVENT_RETENTION_DAYS,
    },
    log: { level: e.BRIDGE_LOG_LEVEL },
    prtg: { baseUrl: stripTrailingSlash(e.BRIDGE_PRTG_BASE_URL) },
    ticketing: {
      baseUrl: stripTrailingSlash(e.BRIDGE_TICKETING_BASE_URL),
      apiKey: e.BRIDGE_TICKETING_API_KEY,
      queue: e.BRIDGE_TICKETING_QUEUE,
      timeoutMs: e.BRIDGE_TICKETING_TIMEOUT_MS,
    },
    ticket: {
      priority: e.BRIDGE_TICKET_PRIORITY,
      category: e.BRIDGE_TICKET_CATEGORY,
      assignmentGroup: e.BRIDGE_TICKET_ASSIGNMENT_GROUP,
    },
  };
  return deepFreeze(config);
}

/** Secret values that must never reach a log line. */
export function secretsOf(config: Config): string[] {
  return [...config.security.tokens, config.ticketing.apiKey];
}

function deepFreeze<T extends object>(value: T): T {
  for (const child of Object.values(value)) {
    if (typeof child === 'object' && child !== null) deepFreeze(child as object);
  }
  return Object.freeze(value);
}
