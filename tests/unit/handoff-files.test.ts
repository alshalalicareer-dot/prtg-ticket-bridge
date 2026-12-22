import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { loadConfig, MIN_TOKEN_LENGTH } from '../../src/config.ts';
import { ALERTS_PATH } from '../../src/http/routes/alerts.ts';
import { validEnv } from '../helpers.ts';

/** Guards the files we hand to other people (Postman, OpenAPI) against drifting from the code. */

interface PostmanItem {
  name: string;
  item?: PostmanItem[];
  request?: { url: string; header?: { key: string; value: string }[] };
}

function read(path: string): string {
  return readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
}

function requests(items: PostmanItem[]): PostmanItem[] {
  return items.flatMap((i) => (i.item === undefined ? [i] : requests(i.item)));
}

const collection = JSON.parse(read('postman/prtg-ticket-bridge.postman_collection.json')) as {
  item: PostmanItem[];
};
const environment = JSON.parse(read('postman/local.postman_environment.json')) as {
  values: { key: string; value: string; type: string }[];
};
const envValue = (key: string): string =>
  environment.values.find((v) => v.key === key)?.value ?? '';

describe('Postman files', () => {
  it('ships the environment variables the collection needs', () => {
    const used = new Set(
      [...JSON.stringify(collection).matchAll(/\{\{(\w+)\}\}/g)].map((m) => m[1] ?? ''),
    );
    // Set by scripts at run time, not by the environment file.
    for (const scripted of ['eventTime', 'repeatEventTime', 'bigMessage']) used.delete(scripted);

    const provided = new Set(environment.values.map((v) => v.key));
    expect([...used].filter((name) => !provided.has(name))).toEqual([]);
  });

  it('only calls the bridge or the mock through variables, never a fixed host', () => {
    for (const { name, request } of requests(collection.item)) {
      expect(request?.url, name).toMatch(/^\{\{(baseUrl|ticketingUrl)\}\}\//);
    }
  });

  it('uses a dev token that the bridge itself would accept', () => {
    const token = envValue('token');
    expect(token.length).toBeGreaterThanOrEqual(MIN_TOKEN_LENGTH);
    expect(() => loadConfig({ ...validEnv(), BRIDGE_TOKEN: token })).not.toThrow();
  });

  it('keeps secrets as variables: no credential is written into any request', () => {
    const text = JSON.stringify(collection);
    expect(text).not.toContain(envValue('token'));
    expect(text).not.toContain(envValue('ticketingKey'));
    expect(environment.values.filter((v) => v.type === 'secret').map((v) => v.key)).toEqual([
      'token',
      'ticketingKey',
    ]);
  });

  it('covers every scenario that was asked for', () => {
    const names = requests(collection.item)
      .map((r) => r.name)
      .join('\n');
    for (const expected of [
      '/healthz',
      '/healthz/queue (healthy)',
      'down',
      'repeat-down',
      'up',
      'duplicate',
      'Bad token',
      'Bad payload',
      'Oversized body',
      'Make ticketing fail',
      'Clear the failure',
      'Reset the mock',
      'retries used up',
    ]) {
      expect(names).toContain(expected);
    }
  });
});

describe('OpenAPI file', () => {
  const spec = read('docs/openapi.yaml');

  it.each([ALERTS_PATH, '/healthz', '/healthz/queue'])('documents %s', (path) => {
    expect(spec).toContain(`\n  ${path}:\n`);
  });

  it('documents every status code the alert route can return', () => {
    for (const code of ['202', '400', '401', '403', '413', '415', '500']) {
      expect(spec).toContain(`'${code}':`);
    }
  });
});
