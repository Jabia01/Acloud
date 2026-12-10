import { Injectable, OnApplicationShutdown } from '@nestjs/common';
import { Pool, PoolClient, QueryResultRow } from 'pg';
import {readFileSync} from 'node:fs';

// Per-process pool size. Keep (API + worker processes) x pool below the database
// or pooler connection limit.
export function poolSize(e: NodeJS.ProcessEnv = process.env) {
  const n = Number(e.DATABASE_POOL_MAX ?? 10);
  if (!Number.isSafeInteger(n) || n < 1 || n > 50) throw new Error('Invalid DATABASE_POOL_MAX');
  return n;
}

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly pool: Pool;

  constructor() {
    if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL is required');
    const connection=new URL(process.env.DATABASE_URL);if(process.env.DATABASE_CA_FILE)connection.searchParams.delete('sslmode');
    this.pool = new Pool({
      connectionString: connection.href,
      ...(process.env.DATABASE_CA_FILE?{ssl:{rejectUnauthorized:true,ca:readFileSync(process.env.DATABASE_CA_FILE,'utf8')}}:{}),
      max: poolSize(), connectionTimeoutMillis: 2000, query_timeout: 2000,
      statement_timeout: 2000, idleTimeoutMillis: 10000,
      // Ends a transaction left open by a stalled request instead of letting it hold
      // row locks indefinitely. Longer than any storage or payment call timeout.
      idle_in_transaction_session_timeout: 60000,
    });
    // An idle socket failure must not crash the process or print connection details.
    this.pool.on('error', () => {});
  }

  async isReachable(): Promise<boolean> {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  query<T extends QueryResultRow = QueryResultRow>(sql: string, values?: unknown[]) {
    return this.pool.query<T>(sql, values);
  }

  async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK').catch(() => {});
      throw error;
    } finally { client.release(); }
  }

  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
