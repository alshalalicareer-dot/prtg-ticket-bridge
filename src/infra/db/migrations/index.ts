import { migration001 } from './001_init.ts';

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
}

/**
 * All schema migrations, in order. Migrations are TypeScript modules rather than .sql files
 * so they ship inside the compiled build without a copy step. Never edit an applied migration;
 * add a new one.
 */
export const MIGRATIONS: readonly Migration[] = [migration001];
