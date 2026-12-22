import { InHouseTicketAdapter } from './adapters/in-house-ticket-adapter.ts';
import { buildApp } from './app.ts';
import { ConfigError, loadConfig, secretsOf } from './config.ts';
import { AlertProcessor } from './domain/alert-processor.ts';
import { openDatabase, pingDatabase, type SqliteDatabase } from './infra/db/connection.ts';
import { SqliteAlertRepository } from './infra/db/sqlite-alert-repository.ts';
import { SqliteEventInbox } from './infra/db/sqlite-event-inbox.ts';
import { OutboxWorker } from './infra/worker.ts';
import { createLogger } from './logger.ts';
import { systemClock } from './ports/clock.ts';
import { registerGracefulShutdown } from './shutdown.ts';

const SHUTDOWN_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig(process.env);
  } catch (err: unknown) {
    if (err instanceof ConfigError) {
      // The logger needs config, so report straight to stderr. Names only, no values.
      process.stderr.write(`${err.message}\n`);
      process.exitCode = 1;
      return;
    }
    throw err;
  }

  const logger = createLogger({ level: config.log.level, secrets: secretsOf(config) });

  let db: SqliteDatabase;
  try {
    db = openDatabase(config.db.path);
  } catch (err: unknown) {
    logger.fatal({ err }, 'failed to open database');
    process.exitCode = 1;
    return;
  }

  const events = new SqliteEventInbox(db);
  const app = buildApp({
    config,
    logger,
    inbox: events,
    queue: events,
    clock: systemClock,
    checkLiveness: () => Promise.resolve(pingDatabase(db)),
  });

  const processor = new AlertProcessor(
    new InHouseTicketAdapter({
      baseUrl: config.ticketing.baseUrl,
      apiKey: config.ticketing.apiKey,
      queue: config.ticketing.queue,
      timeoutMs: config.ticketing.timeoutMs,
    }),
    new SqliteAlertRepository(db),
    {
      debounceSeconds: config.processing.debounceSeconds,
      prtgBaseUrl: config.prtg.baseUrl,
      ticket: config.ticket,
    },
  );
  const worker = new OutboxWorker({
    queue: events,
    processor,
    clock: systemClock,
    logger,
    options: {
      maxAttempts: config.processing.workerMaxAttempts,
      retentionDays: config.processing.eventRetentionDays,
      secrets: secretsOf(config),
    },
  });

  registerGracefulShutdown({
    target: {
      close: async () => {
        // Stop taking requests, then let the event in flight finish, then close the database.
        await app.close();
        await worker.stop();
        db.close();
      },
    },
    logger,
    signals: process,
    signalNames: ['SIGINT', 'SIGTERM'],
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    exit: (code) => process.exit(code),
  });

  try {
    await app.listen({ host: config.server.host, port: config.server.port });
    worker.start();
  } catch (err: unknown) {
    logger.fatal({ err }, 'failed to start');
    db.close();
    process.exitCode = 1;
  }
}

await main();
