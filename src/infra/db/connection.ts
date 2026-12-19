import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import Database from 'better-sqlite3';
import { MIGRATIONS, type Migration } from './migrations/index.ts';

export type SqliteDatabase = Database.Database;

export const IN_MEMORY = ':memory:';

/**
 * Opens the SQLite file and brings the schema up to date.
 * Fails fast if the directory is missing, so a misconfigured volume is noticed at startup
 * instead of the data silently landing somewhere ephemeral.
 */
export function openDatabase(
  path: string,
  migrations: readonly Migration[] = MIGRATIONS,
): SqliteDatabase {
  if (path !== IN_MEMORY) {
    const directory = dirname(resolve(path));
    if (!existsSync(directory)) {
      throw new Error(`Database directory does not exist: ${directory}`);
    }
  }

  const db = new Database(path);
  try {
    db.pragma('journal_mode = WAL');
    // FULL: a committed event survives power loss. Write volume is tiny, so the cost is irrelevant.
    db.pragma('synchronous = FULL');
    db.pragma('foreign_keys = ON');
    db.pragma('busy_timeout = 5000');
    migrate(db, migrations);
  } catch (err: unknown) {
    db.close();
    throw err;
  }
  return db;
}

/** Applies pending migrations, each in its own transaction. */
export function migrate(db: SqliteDatabase, migrations: readonly Migration[]): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version    INTEGER PRIMARY KEY,
      name       TEXT NOT NULL,
      applied_at TEXT NOT NULL
    ) STRICT
  `);

  const applied = new Set(
    db.prepare<[], number>('SELECT version FROM schema_migrations').pluck().all(),
  );
  const known = new Set(migrations.map((m) => m.version));
  const unknown = [...applied].filter((version) => !known.has(version));
  if (unknown.length > 0) {
    throw new Error(
      `Database schema is newer than this build (unknown migrations: ${unknown.join(', ')})`,
    );
  }

  const record = db.prepare<[number, string, string]>(
    'INSERT INTO schema_migrations (version, name, applied_at) VALUES (?, ?, ?)',
  );
  for (const migration of [...migrations].sort((a, b) => a.version - b.version)) {
    if (applied.has(migration.version)) continue;
    db.transaction(() => {
      db.exec(migration.sql);
      record.run(migration.version, migration.name, new Date().toISOString());
    })();
  }
}

/** Liveness probe: true if the database answers a trivial query. */
export function pingDatabase(db: SqliteDatabase): boolean {
  try {
    db.prepare('SELECT 1').get();
    return true;
  } catch {
    return false;
  }
}
