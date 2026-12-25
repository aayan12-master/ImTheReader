import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import type {
  D1Database,
  D1PreparedStatement,
  D1Result,
} from '../src/env.ts';

const D1_MAX_BOUND_PARAMS = 100;
const D1_MAX_SQL_BYTES = 100_000;
const D1_MAX_ROW_BYTES = 2_000_000;

class SqliteD1PreparedStatement implements D1PreparedStatement {
  readonly #db: DatabaseSync;
  readonly #sql: string;
  readonly #params: SQLInputValue[];

  constructor(db: DatabaseSync, sql: string, params: SQLInputValue[] = []) {
    if (new TextEncoder().encode(sql).byteLength > D1_MAX_SQL_BYTES) {
      throw new Error(`D1 limit exceeded: SQL statement > ${D1_MAX_SQL_BYTES} bytes`);
    }
    this.#db = db;
    this.#sql = sql;
    this.#params = params;
  }

  bind(...values: unknown[]): D1PreparedStatement {
    if (values.length > D1_MAX_BOUND_PARAMS) {
      throw new Error(
        `D1 limit exceeded: ${values.length} bound parameters (max ${D1_MAX_BOUND_PARAMS})`
      );
    }
    const normalized: SQLInputValue[] = values.map((v) => {
      if (v === undefined || v === null) return null;
      if (typeof v === 'boolean') return v ? 1 : 0;
      if (typeof v === 'string' || typeof v === 'number' || typeof v === 'bigint') {
        return v;
      }
      if (v instanceof Uint8Array) return v;
      throw new Error(`Unsupported D1 bind value type: ${typeof v}`);
    });
    return new SqliteD1PreparedStatement(this.#db, this.#sql, normalized);
  }

  #assertRowSize(row: Record<string, unknown> | undefined): void {
    if (!row) return;
    const size = new TextEncoder().encode(JSON.stringify(row)).byteLength;
    if (size > D1_MAX_ROW_BYTES) {
      throw new Error(`D1 limit exceeded: row size ${size} > ${D1_MAX_ROW_BYTES}`);
    }
  }

  #executeSync<T>(): D1Result<T> {
    const stmt = this.#db.prepare(this.#sql);
    const trimmed = this.#sql.trimStart().toUpperCase();
    const returnsRows =
      trimmed.startsWith('SELECT') ||
      trimmed.startsWith('WITH') ||
      /\bRETURNING\b/.test(trimmed);

    if (returnsRows) {
      const rows = stmt.all(...this.#params) as Record<string, unknown>[];
      for (const row of rows) this.#assertRowSize(row);
      const isMutation =
        trimmed.startsWith('INSERT') ||
        trimmed.startsWith('UPDATE') ||
        trimmed.startsWith('DELETE');
      const changes = isMutation ? rows.length : 0;
      return {
        results: rows as T[],
        success: true,
        meta: { changes },
      };
    }

    const info = stmt.run(...this.#params);
    return {
      results: [],
      success: true,
      meta: {
        changes: Number(info.changes),
        last_row_id: Number(info.lastInsertRowid),
      },
    };
  }

  async first<T = Record<string, unknown>>(columnName?: string): Promise<T | null> {
    const res = this.#executeSync<Record<string, unknown>>();
    const row = res.results[0];
    if (!row) return null;
    if (columnName !== undefined) {
      return (row[columnName] ?? null) as T | null;
    }
    return row as T;
  }

  async all<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.#executeSync<T>();
  }

  async run<T = Record<string, unknown>>(): Promise<D1Result<T>> {
    return this.#executeSync<T>();
  }

  runSyncForBatch<T>(): D1Result<T> {
    return this.#executeSync<T>();
  }
}

export interface TestD1Harness {
  db: D1Database;
  raw: DatabaseSync;
  queryCount: () => number;
  resetQueryCount: () => void;
  close: () => void;
}

/**
 * Real SQLite adapter mimicking Cloudflare D1 semantics:
 * - PRAGMA foreign_keys = ON
 * - Atomic `batch()` using BEGIN IMMEDIATE / COMMIT / ROLLBACK
 * - Enforces D1's 100 bound-param, 100 KB SQL, and 2 MB row limits
 */
export function createTestD1(): TestD1Harness {
  const raw = new DatabaseSync(':memory:');
  raw.exec('PRAGMA foreign_keys = ON;');
  const migrationsDir = join(import.meta.dirname, '..', 'migrations');
  const migrationFiles = readdirSync(migrationsDir)
    .filter((name) => name.endsWith('.sql'))
    .sort();
  for (const file of migrationFiles) {
    raw.exec(readFileSync(join(migrationsDir, file), 'utf8'));
  }

  let queries = 0;

  const db: D1Database = {
    prepare(query: string): D1PreparedStatement {
      return new SqliteD1PreparedStatement(raw, query);
    },
    async batch<T = Record<string, unknown>>(
      statements: D1PreparedStatement[]
    ): Promise<D1Result<T>[]> {
      queries += 1; // D1 counts an entire batch as 1 query
      const results: D1Result<T>[] = [];
      raw.exec('BEGIN IMMEDIATE;');
      try {
        for (const stmt of statements) {
          results.push((stmt as SqliteD1PreparedStatement).runSyncForBatch<T>());
        }
        raw.exec('COMMIT;');
        return results;
      } catch (err) {
        raw.exec('ROLLBACK;');
        throw err;
      }
    },
    async exec(query: string): Promise<{ count: number; duration: number }> {
      queries += 1;
      const start = performance.now();
      raw.exec(query);
      return { count: 1, duration: performance.now() - start };
    },
  };

  return {
    db,
    raw,
    queryCount: () => queries,
    resetQueryCount: () => {
      queries = 0;
    },
    close: () => raw.close(),
  };
}
