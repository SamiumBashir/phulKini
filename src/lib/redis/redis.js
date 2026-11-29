import Redis from 'ioredis';
import { ENV } from '../config/env.js';

let redis = null;
const memoryStore = new Map();
const MAX_MEMORY_ENTRIES = 10000;

let lastRedisFailureAt = 0;

if (ENV.REDIS.URL) {
  try {
    redis = new Redis(ENV.REDIS.URL, {
      maxRetriesPerRequest: 2,
      enableOfflineQueue: false,
      connectTimeout: 3000,
      lazyConnect: true
    });

    redis.connect().catch((err) => {
      lastRedisFailureAt = Date.now();
      console.warn('⚠️ [REDIS] Initial connection warning:', err.message);
    });

    redis.on('error', (err) => {
      lastRedisFailureAt = Date.now();
      console.warn('⚠️ [REDIS] Client error:', err.message);
    });
  } catch (e) {
    lastRedisFailureAt = Date.now();
    redis = null;
  }
}

function pruneMemoryStore(now = Date.now()) {
  for (const [k, v] of memoryStore.entries()) {
    if (v.expires && now > v.expires) {
      memoryStore.delete(k);
    }
  }
  while (memoryStore.size >= MAX_MEMORY_ENTRIES) {
    const oldestKey = memoryStore.keys().next().value;
    if (oldestKey === undefined) break;
    memoryStore.delete(oldestKey);
  }
}

export function isRedisConfigured() {
  return Boolean(ENV.REDIS.URL);
}

export function getRedisHealth() {
  return {
    configured: Boolean(ENV.REDIS.URL),
    ready: Boolean(redis && redis.status === 'ready'),
    status: redis ? redis.status : 'not_configured',
    lastFailureAt: lastRedisFailureAt || null
  };
}

export function clearMemoryCacheForTesting() {
  memoryStore.clear();
}

export const cache = {
  /**
   * Get cached value
   */
  async get(key) {
    if (redis && redis.status === 'ready') {
      try {
        const val = await redis.get(key);
        return val ? JSON.parse(val) : null;
      } catch (e) {
        lastRedisFailureAt = Date.now();
      }
    }
    const item = memoryStore.get(key);
    if (!item) return null;
    if (item.expires && Date.now() > item.expires) {
      memoryStore.delete(key);
      return null;
    }
    return item.value;
  },

  /**
   * Set cached value with TTL
   */
  async set(key, value, ttlSeconds = 300) {
    if (redis && redis.status === 'ready') {
      try {
        await redis.set(key, JSON.stringify(value), 'EX', ttlSeconds);
        return true;
      } catch (e) {
        lastRedisFailureAt = Date.now();
      }
    }
    const now = Date.now();
    if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
      pruneMemoryStore(now);
    }
    memoryStore.set(key, {
      value,
      expires: ttlSeconds ? now + ttlSeconds * 1000 : null
    });
    return true;
  },

  /**
   * Delete cached key
   */
  async del(key) {
    if (redis && redis.status === 'ready') {
      try {
        await redis.del(key);
      } catch (e) {
        lastRedisFailureAt = Date.now();
      }
    }
    memoryStore.delete(key);
    return true;
  },

  /**
   * Delete all cached keys matching a prefix (e.g. "products:")
   */
  async delByPrefix(prefix) {
    if (typeof prefix !== 'string' || !prefix) return false;

    for (const key of memoryStore.keys()) {
      if (key.startsWith(prefix)) {
        memoryStore.delete(key);
      }
    }

    if (redis && redis.status === 'ready') {
      try {
        let cursor = '0';
        do {
          const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
          cursor = nextCursor;
          if (Array.isArray(keys) && keys.length > 0) {
            await redis.del(...keys);
          }
        } while (cursor !== '0');
      } catch (e) {
        lastRedisFailureAt = Date.now();
      }
    }

    return true;
  },

  /**
   * Atomic increment with expiration for rate limiting.
   * Reports whether Redis served the operation or if degraded in-memory fallback was used.
   */
  async incrWithExpire(key, ttlSeconds = 60, options = {}) {
    const redisClient = options.redisClient !== undefined ? options.redisClient : redis;
    const redisExpected = options.redisExpected !== undefined ? options.redisExpected : Boolean(ENV.REDIS.URL);

    if (redisClient) {
      if (redisClient.status !== 'ready') {
        lastRedisFailureAt = Date.now();
        throw new Error(`Redis not ready (status: ${redisClient.status || 'unknown'})`);
      }

      const pipeline = redisClient.pipeline();
      pipeline.incr(key);
      pipeline.ttl(key);
      const results = await pipeline.exec();

      if (!Array.isArray(results) || results[0]?.[0] || typeof results[0]?.[1] !== 'number') {
        lastRedisFailureAt = Date.now();
        throw new Error(results?.[0]?.[0]?.message || 'Redis pipeline increment failed');
      }

      const currentCount = results[0][1];
      let currentTtl = typeof results[1]?.[1] === 'number' ? results[1][1] : -1;

      if (currentCount === 1 || currentTtl < 0) {
        await redisClient.expire(key, ttlSeconds);
        currentTtl = ttlSeconds;
      }

      return {
        count: currentCount,
        ttl: Math.max(1, currentTtl),
        backend: 'redis',
        degraded: false
      };
    }

    if (redisExpected) {
      lastRedisFailureAt = Date.now();
      throw new Error('Redis is configured/expected but client is unavailable');
    }

    // Bounded in-memory rate limit store (used when Redis is not configured, e.g. local dev/tests)
    return this.incrMemoryWithExpire(key, ttlSeconds);
  },

  incrMemoryWithExpire(key, ttlSeconds = 60) {
    const now = Date.now();
    const existing = memoryStore.get(key);

    if (!existing || now > existing.expires) {
      if (memoryStore.size >= MAX_MEMORY_ENTRIES) {
        pruneMemoryStore(now);
      }
      memoryStore.set(key, {
        value: 1,
        expires: now + ttlSeconds * 1000
      });
      return { count: 1, ttl: ttlSeconds, backend: 'memory', degraded: false };
    }

    existing.value += 1;
    const remainingTtl = Math.max(1, Math.ceil((existing.expires - now) / 1000));
    return { count: existing.value, ttl: remainingTtl, backend: 'memory', degraded: false };
  }
};

export default cache;
