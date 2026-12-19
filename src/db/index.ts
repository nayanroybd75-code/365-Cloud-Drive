import { drizzle } from 'drizzle-orm/node-postgres';
import { Pool } from 'pg';
import * as schema from './schema.ts';

declare global {
  var _postgresPool: Pool | undefined;
}

export const createPool = () => {
  if (!global._postgresPool) {
    global._postgresPool = new Pool({
      host: process.env['SQL_HOST'],
      user: process.env['SQL_USER'],
      password: process.env['SQL_PASSWORD'],
      database: process.env['SQL_DB_NAME'],
      max: 10,
      idleTimeoutMillis: 20000,
      connectionTimeoutMillis: 30000,
      keepAlive: true,
      keepAliveInitialDelayMillis: 10000,
    });

    global._postgresPool.on('error', (err) => {
      console.error('Unexpected error on idle SQL pool client:', err);
    });
  }
  return global._postgresPool;
};

export const pool = createPool();
export const db = drizzle(pool, { schema });

const TRANSIENT_PG_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'ENOTFOUND',
  'ECONNREFUSED',
  '57P01',
  '57P02',
  '57P03',
  '08000',
  '08001',
  '08003',
  '08006',
  '08P01',
]);

export function isTransientDbError(error: unknown): boolean {
  const candidates: Array<Record<string, unknown>> = [];
  if (error && typeof error === 'object') {
    const errObj = error as Record<string, unknown>;
    candidates.push(errObj);
    if (errObj['cause'] && typeof errObj['cause'] === 'object') {
      candidates.push(errObj['cause'] as Record<string, unknown>);
    }
  }
  for (const item of candidates) {
    const code = typeof item['code'] === 'string' ? item['code'] : '';
    if (code && TRANSIENT_PG_CODES.has(code)) return true;
    const msg = typeof item['message'] === 'string' ? item['message'].toLowerCase() : '';
    if (
      msg.includes('connection terminated') ||
      msg.includes('connection reset') ||
      msg.includes('timeout exceeded when trying to connect') ||
      msg.includes('server closed the connection') ||
      msg.includes('client has encountered a connection error')
    ) {
      return true;
    }
  }
  return false;
}

export async function withDbRetry<T>(operation: () => Promise<T>, maxRetries = 2): Promise<T> {
  let lastError: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (error) {
      lastError = error;
      if (attempt < maxRetries && isTransientDbError(error)) {
        await new Promise((resolve) => setTimeout(resolve, attempt === 0 ? 250 : 650));
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}
