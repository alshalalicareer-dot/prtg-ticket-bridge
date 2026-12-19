import { buildApp } from './app.ts';
import { ConfigError, loadConfig, secretsOf } from './config.ts';
import { createLogger } from './logger.ts';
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
  const app = buildApp({ logger });

  registerGracefulShutdown({
    target: app,
    logger,
    signals: process,
    signalNames: ['SIGINT', 'SIGTERM'],
    timeoutMs: SHUTDOWN_TIMEOUT_MS,
    exit: (code) => process.exit(code),
  });

  try {
    await app.listen({ host: config.server.host, port: config.server.port });
  } catch (err: unknown) {
    logger.fatal({ err }, 'failed to start');
    process.exitCode = 1;
  }
}

await main();
