import { randomUUID } from 'node:crypto';
import { getSharedRedis } from './redis-client.js';
import { logger } from '../utils/logger.js';

const DEFAULT_LOCK_TTL_SEC = 300;
const DEFAULT_WAIT_MS = 60_000;
const POLL_MS = 250;

/**
 * Per-repo Redis lock for concurrent healing patch writes.
 * If Redis is unavailable, proceeds without a lock (best-effort).
 */
export async function withRepoPatchLock<T>(
  repository: string,
  fn: () => Promise<T>,
  options?: { ttlSec?: number; waitMs?: number }
): Promise<T> {
  const redis = getSharedRedis();
  if (!redis) {
    return fn();
  }

  const key = `self-healing:patch-lock:${repository}`;
  const token = randomUUID();
  const ttlSec = options?.ttlSec ?? DEFAULT_LOCK_TTL_SEC;
  const waitMs = options?.waitMs ?? DEFAULT_WAIT_MS;
  const deadline = Date.now() + waitMs;

  let acquired = false;
  while (Date.now() < deadline) {
    try {
      if (redis.status !== 'ready') {
        await redis.connect().catch(() => undefined);
      }
      const result = await redis.set(key, token, 'EX', ttlSec, 'NX');
      if (result === 'OK') {
        acquired = true;
        break;
      }
    } catch (error) {
      logger.warn('Patch lock acquire failed; proceeding without lock', {
        repository,
        error: error instanceof Error ? error.message : String(error),
      });
      return fn();
    }
    await sleep(POLL_MS);
  }

  if (!acquired) {
    throw new Error(
      `Could not acquire per-repo patch lock for ${repository} within ${waitMs}ms`
    );
  }

  try {
    return await fn();
  } finally {
    try {
      const current = await redis.get(key);
      if (current === token) {
        await redis.del(key);
      }
    } catch (error) {
      logger.warn('Failed to release patch lock', {
        repository,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}
