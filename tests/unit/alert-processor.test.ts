import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeTicketAdapter } from '../../src/adapters/fake-ticket-adapter.ts';
import { AlertProcessor } from '../../src/domain/alert-processor.ts';
import type { AlertRecord } from '../../src/domain/types.ts';
import { IN_MEMORY, openDatabase, type SqliteDatabase } from '../../src/infra/db/connection.ts';
import { SqliteAlertRepository } from '../../src/infra/db/sqlite-alert-repository.ts';
import type { AlertRepository } from '../../src/ports/alert-repository.ts';
import { TicketingError } from '../../src/ports/ticket-adapter.ts';
import { FIXED_NOW, makeAlert } from '../helpers.ts';

const DEBOUNCE_SECONDS = 120;
const KEY = 'prtg:2041';

const at = (secondsAfterStart: number): Date =>
  new Date(FIXED_NOW.getTime() + secondsAfterStart * 1000);

let db: SqliteDatabase;
let repo: SqliteAlertRepository;
let tickets: FakeTicketAdapter;

function processorFor(alerts: AlertRepository = repo): AlertProcessor {
  return new AlertProcessor(tickets, alerts, {
    debounceSeconds: DEBOUNCE_SECONDS,
    prtgBaseUrl: 'https://prtg.example.local',
    ticket: { priority: 'High', category: 'Network', assignmentGroup: 'NetOps' },
  });
}

beforeEach(() => {
  db = openDatabase(IN_MEMORY);
  repo = new SqliteAlertRepository(db);
  tickets = new FakeTicketAdapter();
});

afterEach(() => {
  db.close();
});

describe('AlertProcessor state machine', () => {
  it('1: down with no ticket creates one and records the sensor as OPEN', async () => {
    const result = await processorFor().process(makeAlert(), at(0));

    expect(result.outcome).toBe('created');
    const ticket = tickets.ticketsFor(KEY);
    expect(ticket).toHaveLength(1);
    expect(result.ticketId).toBe(ticket[0]?.id);
    expect(ticket[0]?.draft).toMatchObject({
      externalKey: KEY,
      title: '[PRTG] SW-HQ-01 (10.1.1.5) is DOWN - Ping',
      priority: 'High',
      category: 'Network',
      assignmentGroup: 'NetOps',
    });
    expect(await repo.get('2041')).toMatchObject({
      state: 'OPEN',
      ticketId: result.ticketId,
      repeatCount: 0,
      firstSeen: at(0),
      resolvedAt: null,
    });
  });

  it('2: down again while open adds a comment and counts the repeat, with no new ticket', async () => {
    const processor = processorFor();
    const first = await processor.process(makeAlert(), at(0));
    const second = await processor.process(makeAlert({ message: 'Still timing out' }), at(60));

    expect(second).toEqual({ outcome: 'updated', ticketId: first.ticketId });
    expect(tickets.tickets.size).toBe(1);
    expect(tickets.ticketsFor(KEY)[0]?.comments).toEqual([expect.stringContaining('Repeat #1')]);
    expect(await repo.get('2041')).toMatchObject({
      repeatCount: 1,
      lastSeen: at(60),
      firstSeen: at(0),
    });

    await processor.process(makeAlert(), at(120));
    expect((await repo.get('2041'))?.repeatCount).toBe(2);
  });

  it('3: up with an open ticket resolves it and notes the downtime', async () => {
    const processor = processorFor();
    const created = await processor.process(makeAlert(), at(0));
    const result = await processor.process(makeAlert({ event: 'up' }), at(270));

    expect(result).toEqual({ outcome: 'resolved', ticketId: created.ticketId });
    const ticket = tickets.ticketsFor(KEY)[0];
    expect(ticket?.status).toBe('resolved');
    expect(ticket?.resolutionNote).toContain('Downtime: 4 min 30 s');
    expect(await repo.get('2041')).toMatchObject({ state: 'RESOLVED', resolvedAt: at(270) });
  });

  it('4: up with no ticket is ignored and never calls ticketing', async () => {
    const result = await processorFor().process(makeAlert({ event: 'up' }), at(0));

    expect(result).toEqual({ outcome: 'ignored', ticketId: null });
    expect(tickets.calls).toEqual([]);
    expect(await repo.get('2041')).toBeNull();
  });

  it('5: down after resolve, outside the debounce window, creates a new ticket', async () => {
    const processor = processorFor();
    const first = await processor.process(makeAlert(), at(0));
    await processor.process(makeAlert({ event: 'up' }), at(300));
    const again = await processor.process(makeAlert(), at(300 + DEBOUNCE_SECONDS + 1));

    expect(again.outcome).toBe('created');
    expect(again.ticketId).not.toBe(first.ticketId);
    expect(tickets.ticketsFor(KEY)).toHaveLength(2);
    expect(await repo.get('2041')).toMatchObject({
      state: 'OPEN',
      ticketId: again.ticketId,
      repeatCount: 0,
      firstSeen: at(300 + DEBOUNCE_SECONDS + 1),
      resolvedAt: null,
    });
  });

  it('6: down after resolve, inside the debounce window, reopens the same ticket', async () => {
    const processor = processorFor();
    const first = await processor.process(makeAlert(), at(0));
    await processor.process(makeAlert({ event: 'up' }), at(300));
    const again = await processor.process(makeAlert(), at(300 + 45));

    expect(again).toEqual({ outcome: 'reopened', ticketId: first.ticketId });
    expect(tickets.ticketsFor(KEY)).toHaveLength(1);
    const ticket = tickets.ticketsFor(KEY)[0];
    expect(ticket).toMatchObject({ status: 'open', reopenCount: 1 });
    expect(ticket?.comments[0]).toContain('45 s after recovery');
    expect(await repo.get('2041')).toMatchObject({
      state: 'OPEN',
      resolvedAt: null,
      firstSeen: at(0),
    });
  });

  it('treats a down exactly at the end of the window as a flap, and one second later as new', async () => {
    const processor = processorFor();
    await processor.process(makeAlert(), at(0));
    await processor.process(makeAlert({ event: 'up' }), at(100));
    expect((await processor.process(makeAlert(), at(100 + DEBOUNCE_SECONDS))).outcome).toBe(
      'reopened',
    );

    await processor.process(makeAlert({ event: 'up' }), at(500));
    expect((await processor.process(makeAlert(), at(500 + DEBOUNCE_SECONDS + 1))).outcome).toBe(
      'created',
    );
  });

  it('7: up when already resolved is ignored', async () => {
    const processor = processorFor();
    const created = await processor.process(makeAlert(), at(0));
    await processor.process(makeAlert({ event: 'up' }), at(60));
    const callsBefore = tickets.calls.length;

    const result = await processor.process(makeAlert({ event: 'up' }), at(70));

    expect(result).toEqual({ outcome: 'ignored', ticketId: created.ticketId });
    expect(tickets.calls).toHaveLength(callsBefore);
    expect((await repo.get('2041'))?.resolvedAt).toEqual(at(60));
  });

  it('survives a repeated flap: reopen, resolve, reopen keeps one ticket', async () => {
    const processor = processorFor();
    const first = await processor.process(makeAlert(), at(0));
    await processor.process(makeAlert({ event: 'up' }), at(60));
    await processor.process(makeAlert(), at(90));
    await processor.process(makeAlert({ event: 'up' }), at(150));
    const third = await processor.process(makeAlert(), at(180));

    expect(third).toEqual({ outcome: 'reopened', ticketId: first.ticketId });
    expect(tickets.ticketsFor(KEY)).toHaveLength(1);
    expect(tickets.ticketsFor(KEY)[0]?.reopenCount).toBe(2);
  });
});

describe('AlertProcessor recovery and failure', () => {
  it('13: a crash after the ticket was created but before state was saved creates no duplicate', async () => {
    let failSaves = 1;
    const flaky: AlertRepository = {
      get: (id) => repo.get(id),
      save: (record: AlertRecord) => {
        if (failSaves > 0) {
          failSaves -= 1;
          return Promise.reject(new Error('process crashed'));
        }
        return repo.save(record);
      },
    };
    const processor = processorFor(flaky);

    await expect(processor.process(makeAlert(), at(0))).rejects.toThrow('process crashed');
    expect(tickets.ticketsFor(KEY)).toHaveLength(1);
    expect(await repo.get('2041')).toBeNull();

    const retry = await processor.process(makeAlert(), at(30));

    expect(tickets.ticketsFor(KEY)).toHaveLength(1);
    expect(retry.ticketId).toBe(tickets.ticketsFor(KEY)[0]?.id);
    expect(await repo.get('2041')).toMatchObject({ state: 'OPEN', ticketId: retry.ticketId });
  });

  it('14: with no local state but an open ticket, findOpen rebuilds the mapping (updated, not created)', async () => {
    const existing = await tickets.create({
      externalKey: KEY,
      title: 't',
      description: 'd',
      priority: 'High',
      category: 'Network',
      assignmentGroup: 'NetOps',
    });
    tickets.calls.length = 0;

    const result = await processorFor().process(makeAlert(), at(0));

    expect(result).toEqual({ outcome: 'updated', ticketId: existing });
    expect(tickets.calls).toEqual(['findOpen', 'comment']);
    expect(tickets.tickets.size).toBe(1);
    expect(await repo.get('2041')).toMatchObject({
      state: 'OPEN',
      ticketId: existing,
      repeatCount: 1,
    });
  });

  it.each(['create', 'comment', 'resolve', 'reopen'] as const)(
    'leaves state unchanged when %s fails',
    async (operation) => {
      const processor = processorFor();
      const setup: Record<typeof operation, () => Promise<void>> = {
        create: () => Promise.resolve(),
        comment: async () => {
          await processor.process(makeAlert(), at(0));
        },
        resolve: async () => {
          await processor.process(makeAlert(), at(0));
        },
        reopen: async () => {
          await processor.process(makeAlert(), at(0));
          await processor.process(makeAlert({ event: 'up' }), at(10));
        },
      };
      const trigger = {
        create: () => processor.process(makeAlert(), at(0)),
        comment: () => processor.process(makeAlert(), at(30)),
        resolve: () => processor.process(makeAlert({ event: 'up' }), at(30)),
        reopen: () => processor.process(makeAlert(), at(30)),
      };
      await setup[operation]();
      const before = await repo.get('2041');

      tickets.failNext(1, true, operation);
      await expect(trigger[operation]()).rejects.toBeInstanceOf(TicketingError);

      expect(await repo.get('2041')).toEqual(before);
    },
  );
});

describe('ticket content', () => {
  it('escapes PRTG text before it reaches the ticket', async () => {
    await processorFor().process(
      makeAlert({
        deviceName: '<img src=x onerror=alert(1)>',
        message: 'a "quoted" <b>message</b>\r\nsecond line',
      }),
      at(0),
    );

    const { title, description } = tickets.ticketsFor(KEY)[0]?.draft ?? {
      title: '',
      description: '',
    };
    expect(title).not.toContain('<');
    expect(description).not.toMatch(/<(img|b)/);
    expect(description).toContain('&lt;b&gt;message&lt;/b&gt;');
    expect(description).toContain('&quot;quoted&quot;');
    expect(description).not.toContain('\r');
  });
});
