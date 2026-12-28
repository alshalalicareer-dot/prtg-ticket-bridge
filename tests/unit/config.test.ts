import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig, secretsOf } from '../../src/config.ts';
import { TEST_API_KEY, TEST_TOKEN, TEST_TOKEN_NEXT, validEnv } from '../helpers.ts';

function issuesFor(env: Record<string, string | undefined>): readonly string[] {
  try {
    loadConfig(env);
  } catch (err: unknown) {
    if (err instanceof ConfigError) return err.issues;
    throw err;
  }
  throw new Error('expected ConfigError');
}

describe('loadConfig', () => {
  it('parses a valid environment and applies documented defaults', () => {
    const config = loadConfig(validEnv());

    expect(config).toEqual({
      server: { host: '127.0.0.1', port: 8080, trustedProxy: null },
      security: { tokens: [TEST_TOKEN], allowedIps: ['10.0.0.5'] },
      db: { path: './data/test.db' },
      processing: {
        debounceSeconds: 120,
        workerMaxAttempts: 12,
        queueStaleSeconds: 600,
        eventRetentionDays: 30,
      },
      log: { level: 'info' },
      prtg: { baseUrl: 'https://prtg.example.local' },
      ticketing: {
        baseUrl: 'https://tickets.example.local/api',
        apiKey: TEST_API_KEY,
        queue: 'NETWORK',
        timeoutMs: 10_000,
      },
      ticket: { priority: 'High', category: 'Network', assignmentGroup: 'Network Operations' },
    });
  });

  it('reads the ticket routing fields from the environment', () => {
    const config = loadConfig({
      ...validEnv(),
      BRIDGE_TICKET_PRIORITY: 'P2',
      BRIDGE_TICKET_CATEGORY: 'Infrastructure',
      BRIDGE_TICKET_ASSIGNMENT_GROUP: 'NetOps',
    });

    expect(config.ticket).toEqual({
      priority: 'P2',
      category: 'Infrastructure',
      assignmentGroup: 'NetOps',
    });
  });

  it('reads optional values when set', () => {
    const config = loadConfig({
      ...validEnv(),
      BRIDGE_TOKEN_NEXT: TEST_TOKEN_NEXT,
      BRIDGE_ALLOWED_IPS: ' 10.0.0.5 , 192.168.10.0/24,fd00::/8 ',
      BRIDGE_TRUSTED_PROXY: '127.0.0.1',
      BRIDGE_PORT: '9443',
      BRIDGE_DEBOUNCE_SECONDS: '0',
      BRIDGE_LOG_LEVEL: 'debug',
    });

    expect(config.security.tokens).toEqual([TEST_TOKEN, TEST_TOKEN_NEXT]);
    expect(config.security.allowedIps).toEqual(['10.0.0.5', '192.168.10.0/24', 'fd00::/8']);
    expect(config.server.trustedProxy).toBe('127.0.0.1');
    expect(config.server.port).toBe(9443);
    expect(config.processing.debounceSeconds).toBe(0);
    expect(config.log.level).toBe('debug');
  });

  it('returns a frozen object', () => {
    const config = loadConfig(validEnv());
    expect(Object.isFrozen(config)).toBe(true);
    expect(Object.isFrozen(config.security.tokens)).toBe(true);
  });

  it('ignores variables without the BRIDGE_ prefix', () => {
    expect(() => loadConfig({ ...validEnv(), PATH: '/usr/bin', TOKEN: 'x' })).not.toThrow();
  });

  it('reports every missing required variable at once', () => {
    const issues = issuesFor({});
    expect(issues).toEqual(
      expect.arrayContaining([
        'BRIDGE_TOKEN: is required',
        'BRIDGE_ALLOWED_IPS: is required',
        'BRIDGE_DB_PATH: is required',
        'BRIDGE_PRTG_BASE_URL: is required',
        'BRIDGE_TICKETING_BASE_URL: is required',
        'BRIDGE_TICKETING_API_KEY: is required',
        'BRIDGE_TICKETING_QUEUE: is required',
      ]),
    );
    expect(issues).toHaveLength(7);
  });

  it('treats empty and blank values as unset', () => {
    expect(issuesFor({ ...validEnv(), BRIDGE_DB_PATH: '   ' })).toEqual([
      'BRIDGE_DB_PATH: is required',
    ]);
    expect(loadConfig({ ...validEnv(), BRIDGE_PORT: '' }).server.port).toBe(8080);
  });

  it('rejects a short token without echoing its value', () => {
    const shortToken = 'short-secret-value';
    let message = '';
    try {
      loadConfig({ ...validEnv(), BRIDGE_TOKEN: shortToken });
    } catch (err: unknown) {
      message = (err as Error).message;
    }
    expect(message).toContain('BRIDGE_TOKEN: must be at least 32 characters');
    expect(message).not.toContain(shortToken);
  });

  it('rejects a rotation token equal to the current token', () => {
    expect(issuesFor({ ...validEnv(), BRIDGE_TOKEN_NEXT: TEST_TOKEN })).toEqual([
      'BRIDGE_TOKEN_NEXT: must differ from BRIDGE_TOKEN',
    ]);
  });

  it.each(['10.0.0.300', '10.0.0.0/33', 'example.com', '10.0.0.0/8/1', '10.0.0.0/abc', ','])(
    'rejects invalid allowlist entry %j',
    (value) => {
      expect(issuesFor({ ...validEnv(), BRIDGE_ALLOWED_IPS: value })).toHaveLength(1);
    },
  );

  it('rejects a non-IP trusted proxy and listen host', () => {
    const issues = issuesFor({
      ...validEnv(),
      BRIDGE_TRUSTED_PROXY: 'proxy.local',
      BRIDGE_HOST: 'localhost',
    });
    expect(issues).toEqual([
      'BRIDGE_TRUSTED_PROXY: must be an IP address',
      'BRIDGE_HOST: must be an IP address',
    ]);
  });

  it('requires https for the ticketing API', () => {
    expect(
      issuesFor({ ...validEnv(), BRIDGE_TICKETING_BASE_URL: 'http://tickets.example.local' }),
    ).toEqual([
      'BRIDGE_TICKETING_BASE_URL: must be an https URL (plain http is allowed only for localhost, for development)',
    ]);
  });

  it.each(['http://localhost:9090', 'http://127.0.0.1:9090/api', 'http://[::1]:9090'])(
    'allows plain http to the local machine (%s), for the dev mock server',
    (url) => {
      expect(() => loadConfig({ ...validEnv(), BRIDGE_TICKETING_BASE_URL: url })).not.toThrow();
    },
  );

  it.each(['http://localhost.evil.example', 'http://10.0.0.5:9090', 'ftp://localhost'])(
    'still rejects non-local plain http and other schemes (%s)',
    (url) => {
      expect(issuesFor({ ...validEnv(), BRIDGE_TICKETING_BASE_URL: url })).toHaveLength(1);
    },
  );

  it('accepts http for PRTG but rejects other schemes', () => {
    expect(() =>
      loadConfig({ ...validEnv(), BRIDGE_PRTG_BASE_URL: 'http://prtg.local' }),
    ).not.toThrow();
    expect(issuesFor({ ...validEnv(), BRIDGE_PRTG_BASE_URL: 'ftp://prtg.local' })).toEqual([
      'BRIDGE_PRTG_BASE_URL: must be an http(s) URL',
    ]);
  });

  it.each([
    ['BRIDGE_PORT', '0', 'must be at least 1'],
    ['BRIDGE_PORT', '70000', 'must be at most 65535'],
    ['BRIDGE_PORT', 'abc', 'must be a whole number'],
    ['BRIDGE_PORT', '80.5', 'must be a whole number'],
    ['BRIDGE_WORKER_MAX_ATTEMPTS', '0', 'must be at least 1'],
    ['BRIDGE_QUEUE_STALE_SECONDS', '10', 'must be at least 30'],
    ['BRIDGE_TICKETING_TIMEOUT_MS', '500', 'must be at least 1000'],
  ])('rejects %s=%s', (name, value, message) => {
    expect(issuesFor({ ...validEnv(), [name]: value })).toEqual([`${name}: ${message}`]);
  });

  it('rejects an unknown log level', () => {
    expect(issuesFor({ ...validEnv(), BRIDGE_LOG_LEVEL: 'verbose' })).toHaveLength(1);
  });
});

describe('secretsOf', () => {
  it('lists every token and the ticketing API key', () => {
    const config = loadConfig({ ...validEnv(), BRIDGE_TOKEN_NEXT: TEST_TOKEN_NEXT });
    expect(secretsOf(config)).toEqual([TEST_TOKEN, TEST_TOKEN_NEXT, TEST_API_KEY]);
  });
});
