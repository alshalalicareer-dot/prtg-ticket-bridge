import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { discardCommand, requeueCommand, UsageError } from '../../src/cli/commands.ts';
import type { AlertEvent } from '../../src/domain/types.ts';
import { IN_MEMORY, openDatabase, type SqliteDatabase } from '../../src/infra/db/connection.ts';
import { SqliteEventInbox } from '../../src/infra/db/sqlite-event-inbox.ts';
import { FIXED_NOW, makeAlert, MutableClock } from '../helpers.ts';

const LEASE_MS = 60_000;

let db: SqliteDatabase;
let queue: SqliteEventInbox;
let clock: MutableClock;
let counter = 0;

async function store(alert: AlertEvent): Promise<string> {
  counter += 1;
  const { eventId } = await queue.append(
    { ...alert, eventTime: `t${String(counter)}` },
    clock.now(),
  );
  return eventId;
}

function status(id: string): string | undefined {
  return db.prepare<[string], string>('SELECT status FROM events WHERE id = ?').pluck().get(id);
}

beforeEach(() => {
  db = openDatabase(IN_MEMORY);
  queue = new SqliteEventInbox(db);
  clock = new MutableClock();
  counter = 0;
});

afterEach(() => {
  db.close();
});

describe('claimNext', () => {
  it('hands out events oldest first, across sensors', async () => {
    const a = await store(makeAlert({ sensorId: '1' }));
    const b = await store(makeAlert({ sensorId: '2' }));

    const first = await queue.claimNext(clock.now(), LEASE_MS);
    await queue.complete(a, 'created', 'T-1');
    const second = await queue.claimNext(clock.now(), LEASE_MS);

    expect([first?.id, second?.id]).toEqual([a, b]);
  });

  it('counts the claim as an attempt and reserves the event', async () => {
    const id = await store(makeAlert());

    const claimed = await queue.claimNext(clock.now(), LEASE_MS);

    expect(claimed).toMatchObject({ id, sensorId: '2041', attempts: 1, receivedAt: FIXED_NOW });
    expect(JSON.parse(claimed?.payload ?? '{}')).toMatchObject({ sensorId: '2041', event: 'down' });
    expect(status(id)).toBe('PROCESSING');
    expect(await queue.claimNext(clock.now(), LEASE_MS)).toBeNull();
  });

  it("does not start a sensor's later event while an earlier one is unfinished", async () => {
    const first = await store(makeAlert({ sensorId: '1', event: 'down' }));
    await store(makeAlert({ sensorId: '1', event: 'up' }));

    await queue.claimNext(clock.now(), LEASE_MS);
    expect(await queue.claimNext(clock.now(), LEASE_MS)).toBeNull();

    await queue.retryLater(first, new Date(clock.now().getTime() + 5_000), 'x');
    expect(await queue.claimNext(clock.now(), LEASE_MS)).toBeNull();
  });

  it('does not let a DEAD event block later ones for the same sensor', async () => {
    const first = await store(makeAlert({ sensorId: '1' }));
    const second = await store(makeAlert({ sensorId: '1', message: 'again' }));
    await queue.claimNext(clock.now(), LEASE_MS);
    await queue.markDead(first, 'boom');

    expect((await queue.claimNext(clock.now(), LEASE_MS))?.id).toBe(second);
  });

  it('waits for next_attempt_at, and reclaims an expired lease', async () => {
    const id = await store(makeAlert());
    await queue.claimNext(clock.now(), LEASE_MS);
    await queue.retryLater(id, new Date(clock.now().getTime() + 10_000), 'later');

    expect(await queue.claimNext(clock.now(), LEASE_MS)).toBeNull();
    clock.advance(10_000);
    expect((await queue.claimNext(clock.now(), LEASE_MS))?.attempts).toBe(2);

    clock.advance(LEASE_MS - 1);
    expect(await queue.claimNext(clock.now(), LEASE_MS)).toBeNull();
    clock.advance(1);
    expect((await queue.claimNext(clock.now(), LEASE_MS))?.attempts).toBe(3);
  });
});

describe('stats', () => {
  it('counts pending and dead events and reports the oldest pending', async () => {
    expect(await queue.stats()).toEqual({ pending: 0, dead: 0, oldestPendingAt: null });

    const old = await store(makeAlert({ sensorId: '1' }));
    clock.advance(30_000);
    await store(makeAlert({ sensorId: '2' }));
    clock.advance(30_000);
    await store(makeAlert({ sensorId: '3' }));
    await queue.claimNext(clock.now(), LEASE_MS);
    await queue.markDead(old, 'x');

    expect(await queue.stats()).toEqual({
      pending: 2,
      dead: 1,
      oldestPendingAt: new Date(FIXED_NOW.getTime() + 30_000),
    });
  });
});

describe('purgeDone', () => {
  it('deletes only DONE events received before the cutoff', async () => {
    const oldDone = await store(makeAlert({ sensorId: '1' }));
    const oldDead = await store(makeAlert({ sensorId: '2' }));
    await queue.claimNext(clock.now(), LEASE_MS);
    await queue.complete(oldDone, 'created', 'T-1');
    await queue.claimNext(clock.now(), LEASE_MS);
    await queue.markDead(oldDead, 'x');
    clock.advance(1_000);
    const recentDone = await store(makeAlert({ sensorId: '3' }));
    await queue.claimNext(clock.now(), LEASE_MS);
    await queue.complete(recentDone, 'created', 'T-3');

    const purged = await queue.purgeDone(new Date(FIXED_NOW.getTime() + 500));

    expect(purged).toBe(1);
    expect([status(oldDone), status(oldDead), status(recentDone)]).toEqual([
      undefined,
      'DEAD',
      'DONE',
    ]);
  });
});

describe('ops commands', () => {
  async function makeDead(sensorId: string): Promise<string> {
    const id = await store(makeAlert({ sensorId }));
    await queue.claimNext(clock.now(), LEASE_MS);
    await queue.markDead(id, 'ticketing said 400');
    return id;
  }

  it('requeue puts named DEAD events back with attempts reset', async () => {
    const id = await makeDead('1');
    const other = await makeDead('2');
    clock.advance(1_000);

    const message = await requeueCommand([id], queue, clock);

    expect(message).toBe('Requeued 1 event(s).');
    expect(status(id)).toBe('PENDING');
    expect(status(other)).toBe('DEAD');
    const claimed = await queue.claimNext(clock.now(), LEASE_MS);
    expect(claimed).toMatchObject({ id, attempts: 1 });
  });

  it('requeue --all-dead requeues every DEAD event', async () => {
    await makeDead('1');
    await makeDead('2');

    expect(await requeueCommand(['--all-dead'], queue, clock)).toBe('Requeued 2 event(s).');
    expect((await queue.stats()).dead).toBe(0);
  });

  it('requeue refuses events that are not DEAD, and bad usage', async () => {
    const pending = await store(makeAlert({ sensorId: '5' }));

    await expect(requeueCommand([pending], queue, clock)).rejects.toThrow(UsageError);
    await expect(requeueCommand([], queue, clock)).rejects.toThrow(/Usage/);
    await expect(requeueCommand(['--all-dead', 'abc'], queue, clock)).rejects.toThrow(/Usage/);
    await expect(requeueCommand(['--oops'], queue, clock)).rejects.toThrow(/Unknown option/);
    expect(status(pending)).toBe('PENDING');
  });

  it('discard marks DEAD and PENDING events DONE/ignored so they never run', async () => {
    const dead = await makeDead('1');
    const pending = await store(makeAlert({ sensorId: '2' }));

    expect(await discardCommand([dead, pending], queue)).toBe('Discarded 2 event(s).');

    expect([status(dead), status(pending)]).toEqual(['DONE', 'DONE']);
    expect(db.prepare('SELECT outcome FROM events WHERE id = ?').pluck().get(dead)).toBe('ignored');
    expect(await queue.claimNext(clock.now(), LEASE_MS)).toBeNull();
  });

  it('discard refuses unknown ids and bad usage', async () => {
    await expect(discardCommand(['nope'], queue)).rejects.toThrow(UsageError);
    await expect(discardCommand([], queue)).rejects.toThrow(/Usage/);
    await expect(discardCommand(['--all'], queue)).rejects.toThrow(/Usage/);
  });
});
