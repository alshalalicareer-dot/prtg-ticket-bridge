import type { AlertRepository } from '../ports/alert-repository.ts';
import type { TicketAdapter } from '../ports/ticket-adapter.ts';
import {
  externalKeyFor,
  reopenComment,
  repeatComment,
  resolutionNote,
  ticketDescription,
  ticketTitle,
} from './templates.ts';
import type { AlertEvent, AlertRecord, ProcessResult } from './types.ts';

export interface AlertProcessorOptions {
  /** A `down` this soon after recovery reopens the ticket instead of creating a new one. */
  readonly debounceSeconds: number;
  readonly prtgBaseUrl: string;
  readonly ticket: {
    readonly priority: string;
    readonly category: string;
    readonly assignmentGroup: string;
  };
}

/**
 * The per-sensor state machine (docs/architecture.md, "State model").
 * Depends only on ports. The ticketing call comes first and the state is saved after it,
 * so a failed call leaves the state untouched and the whole event can be retried.
 *
 * Time comes from `receivedAt` (when PRTG's event reached us), not from the wall clock, so a
 * backlog processed late still measures flaps and downtime correctly.
 */
export class AlertProcessor {
  private readonly tickets: TicketAdapter;
  private readonly alerts: AlertRepository;
  private readonly options: AlertProcessorOptions;

  constructor(tickets: TicketAdapter, alerts: AlertRepository, options: AlertProcessorOptions) {
    this.tickets = tickets;
    this.alerts = alerts;
    this.options = options;
  }

  async process(alert: AlertEvent, receivedAt: Date): Promise<ProcessResult> {
    const current = await this.alerts.get(alert.sensorId);
    return alert.event === 'down'
      ? this.onDown(alert, receivedAt, current)
      : this.onUp(alert, receivedAt, current);
  }

  private async onDown(
    alert: AlertEvent,
    receivedAt: Date,
    current: AlertRecord | null,
  ): Promise<ProcessResult> {
    if (current?.state === 'OPEN') {
      return this.repeatDown(alert, receivedAt, current);
    }
    if (current?.state === 'RESOLVED' && this.isWithinDebounce(current, receivedAt)) {
      return this.reopen(alert, receivedAt, current);
    }
    if (current === null) {
      // No local state: the ticketing system may still hold an open ticket (lost database,
      // or a crash after the ticket was created but before the state was saved).
      const existing = await this.tickets.findOpen(externalKeyFor(alert.sensorId));
      if (existing !== null) return this.adopt(alert, receivedAt, existing);
    }
    return this.create(alert, receivedAt);
  }

  private async onUp(
    alert: AlertEvent,
    receivedAt: Date,
    current: AlertRecord | null,
  ): Promise<ProcessResult> {
    if (current?.state !== 'OPEN') {
      return { outcome: 'ignored', ticketId: current?.ticketId ?? null };
    }
    const downtimeMs = receivedAt.getTime() - current.firstSeen.getTime();
    await this.tickets.resolve(current.ticketId, resolutionNote(alert, receivedAt, downtimeMs));
    await this.alerts.save({
      ...current,
      state: 'RESOLVED',
      lastSeen: receivedAt,
      resolvedAt: receivedAt,
    });
    return { outcome: 'resolved', ticketId: current.ticketId };
  }

  private async create(alert: AlertEvent, receivedAt: Date): Promise<ProcessResult> {
    const { priority, category, assignmentGroup } = this.options.ticket;
    const ticketId = await this.tickets.create({
      externalKey: externalKeyFor(alert.sensorId),
      title: ticketTitle(alert),
      description: ticketDescription(alert, receivedAt, this.options.prtgBaseUrl),
      priority,
      category,
      assignmentGroup,
    });
    await this.alerts.save(newRecord(alert, ticketId, receivedAt, 0));
    return { outcome: 'created', ticketId };
  }

  private async repeatDown(
    alert: AlertEvent,
    receivedAt: Date,
    current: AlertRecord,
  ): Promise<ProcessResult> {
    const repeatCount = current.repeatCount + 1;
    await this.tickets.comment(current.ticketId, repeatComment(alert, receivedAt, repeatCount));
    await this.alerts.save({ ...current, lastSeen: receivedAt, repeatCount });
    return { outcome: 'updated', ticketId: current.ticketId };
  }

  /** Rebuilds local state around a ticket that already exists, then records this down as a repeat. */
  private async adopt(
    alert: AlertEvent,
    receivedAt: Date,
    ticketId: string,
  ): Promise<ProcessResult> {
    await this.tickets.comment(ticketId, repeatComment(alert, receivedAt, 1));
    await this.alerts.save(newRecord(alert, ticketId, receivedAt, 1));
    return { outcome: 'updated', ticketId };
  }

  private async reopen(
    alert: AlertEvent,
    receivedAt: Date,
    current: AlertRecord,
  ): Promise<ProcessResult> {
    const resolvedAt = current.resolvedAt ?? current.lastSeen;
    const seconds = (receivedAt.getTime() - resolvedAt.getTime()) / 1000;
    await this.tickets.reopen(current.ticketId, reopenComment(alert, receivedAt, seconds));
    await this.alerts.save({ ...current, state: 'OPEN', lastSeen: receivedAt, resolvedAt: null });
    return { outcome: 'reopened', ticketId: current.ticketId };
  }

  private isWithinDebounce(current: AlertRecord, receivedAt: Date): boolean {
    const resolvedAt = current.resolvedAt ?? current.lastSeen;
    return receivedAt.getTime() - resolvedAt.getTime() <= this.options.debounceSeconds * 1000;
  }
}

function newRecord(
  alert: AlertEvent,
  ticketId: string,
  receivedAt: Date,
  repeatCount: number,
): AlertRecord {
  return {
    sensorId: alert.sensorId,
    deviceId: alert.deviceId,
    deviceName: alert.deviceName,
    host: alert.host,
    ticketId,
    state: 'OPEN',
    firstSeen: receivedAt,
    lastSeen: receivedAt,
    resolvedAt: null,
    repeatCount,
  };
}
