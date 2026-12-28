import type { AlertRecord } from '../domain/types.ts';

/** Remembers which sensor has which ticket and in which state. */
export interface AlertRepository {
  get(sensorId: string): Promise<AlertRecord | null>;
  /** Inserts or replaces the row for `record.sensorId`. */
  save(record: AlertRecord): Promise<void>;
}
