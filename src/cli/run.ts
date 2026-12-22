import { ConfigError, loadConfig } from '../config.ts';
import { openDatabase } from '../infra/db/connection.ts';
import { SqliteEventInbox } from '../infra/db/sqlite-event-inbox.ts';
import type { EventQueue } from '../ports/event-queue.ts';
import { UsageError } from './commands.ts';

/** Shared entry for the ops scripts: load config, open the database, run, report, close. */
export async function runCli(command: (queue: EventQueue) => Promise<string>): Promise<void> {
  try {
    const config = loadConfig(process.env);
    const db = openDatabase(config.db.path);
    try {
      process.stdout.write(`${await command(new SqliteEventInbox(db))}\n`);
    } finally {
      db.close();
    }
  } catch (err: unknown) {
    // Messages from ConfigError / UsageError name variables or arguments, never secrets.
    const known = err instanceof ConfigError || err instanceof UsageError;
    process.stderr.write(
      `${known ? err.message : 'Command failed. Check the database path and permissions.'}\n`,
    );
    process.exitCode = 1;
  }
}
