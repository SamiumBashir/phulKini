import net from 'node:net';
import crypto from 'node:crypto';
import cache from '../redis/redis.js';
import { ENV } from '../config/env.js';

const SAFE_IDENTIFIER_REGEX = /^[a-zA-Z0-9._:@-]{1,128}$/;

/**
 * Validate and sanitize a rate-limit identifier to prevent Redis key injection
 * and unbounded memory growth.
 * @param {string} identifier
 * @returns {{ valid: boolean, key?: string }}
 */
export function sanitizeRateLimitKey(identifier) {
  if (typeof identifier !== 'string') {
    return { valid: false };
  }

  const trimmed = identifier.trim();
  if (!trimmed || trimmed.length > 128) {
    return { valid: false };
  }

  // Reject control characters, whitespace, Redis pattern metacharacters, or path traversal
  if (/[\s\r\n\0*?[\]{}]/.test(trimmed) || trimmed.includes('..')) {
    return { valid: false };
  }

  if (!SAFE_IDENTIFIER_REGEX.test(trimmed)) {
    return { valid: false };
  }

  return { valid: true, key: `ratelimit:${trimmed}` };
}

/**
 * Compute a safe fixed-length key suffix for arbitrary untrusted values (e.g. emails).
 * @param {string} value
 * @returns {string}
 */
export function hashIdentifierPart(value) {
  return crypto.createHash('sha256').update(String(value || '')).digest('hex').slice(0, 24);
}

/**
 * Check rate limit for an identifier using atomic Redis increment with safe degraded fallback.
 *
 * Degraded policy when Redis fails:
 * - Never silently returns unlimited `allowed: true`.
 * - If `failClosed` is enabled (or `ENV.SECURITY.RATE_LIMIT_FAIL_CLOSED` is true on sensitive
 *   endpoints in production), denies the request immediately (`allowed: false`).
 * - Otherwise enforces a tightened bounded in-memory rate limit (for sensitive endpoints,
 *   halved cap per node instance) and fails closed if memory tracking itself fails.
 *
 * @param {string} identifier (e.g. `login:192.168.1.1`)
 * @param {number} maxRequests
 * @param {number} windowSeconds
 * @param {Object} [options]
 * @param {boolean} [options.sensitive=false]
 * @param {boolean} [options.failClosed=false]
 * @param {Object} [options.cacheStore] - Injectable cache store for testing
 * @returns {Promise<{ allowed: boolean, remaining: number, resetIn: number, degraded?: boolean, blockedReason?: string }>}
 */
export async function checkRateLimit(
  identifier,
  maxRequests = 20,
  windowSeconds = 60,
  options = {}
) {
  const sanitized = sanitizeRateLimitKey(identifier);
  if (!sanitized.valid) {
    return {
      allowed: false,
      remaining: 0,
      resetIn: windowSeconds,
      blockedReason: 'INVALID_IDENTIFIER'
    };
  }

  const safeMax = Number.isInteger(maxRequests) && maxRequests > 0 ? maxRequests : 1;
  const safeWindow = Number.isInteger(windowSeconds) && windowSeconds > 0 ? windowSeconds : 60;

  const isSensitive =
    Boolean(options.sensitive) ||
    /^(login|register|otp|auth|password_reset|order_track|order_detail):/.test(identifier.trim());
  const store = options.cacheStore || cache;
  const shouldFailClosed = Boolean(
    options.failClosed || (isSensitive && ENV.IS_PRODUCTION && ENV.SECURITY?.RATE_LIMIT_FAIL_CLOSED)
  );

  try {
    const result = await store.incrWithExpire(sanitized.key, safeWindow, {
      redisClient: options.redisClient,
      redisExpected: options.redisExpected
    });

    if (!result || typeof result.count !== 'number' || Number.isNaN(result.count)) {
      throw new Error('Malformed rate limit counter response');
    }

    if (result.count > safeMax) {
      return {
        allowed: false,
        remaining: 0,
        resetIn: result.ttl || safeWindow,
        degraded: Boolean(result.degraded)
      };
    }

    return {
      allowed: true,
      remaining: Math.max(0, safeMax - result.count),
      resetIn: result.ttl || safeWindow,
      degraded: Boolean(result.degraded)
    };
  } catch (error) {
    console.warn(`⚠️ [RATE_LIMIT] Primary limiter failure (${error.message}); engaging safe degraded mode.`);

    if (shouldFailClosed) {
      return {
        allowed: false,
        remaining: 0,
        resetIn: safeWindow,
        degraded: true,
        blockedReason: 'RATE_LIMITER_UNAVAILABLE'
      };
    }

    // Safe degraded fallback: bounded in-memory enforcement with stricter cap for sensitive endpoints
    try {
      const degradedMax = isSensitive ? Math.max(1, Math.min(safeMax, Math.ceil(safeMax / 2))) : safeMax;
      const fallbackResult = store.incrMemoryWithExpire(`${sanitized.key}:degraded`, safeWindow);

      if (fallbackResult.count > degradedMax) {
        return {
          allowed: false,
          remaining: 0,
          resetIn: fallbackResult.ttl,
          degraded: true,
          blockedReason: 'DEGRADED_LIMIT_EXCEEDED'
        };
      }

      return {
        allowed: true,
        remaining: Math.max(0, degradedMax - fallbackResult.count),
        resetIn: fallbackResult.ttl,
        degraded: true
      };
    } catch {
      // Never fail open if fallback also fails
      return {
        allowed: false,
        remaining: 0,
        resetIn: safeWindow,
        degraded: true,
        blockedReason: 'RATE_LIMITER_FAILURE'
      };
    }
  }
}

function extractValidIp(rawValue) {
  if (!rawValue || typeof rawValue !== 'string') return null;
  const candidate = rawValue.trim();
  // Strip IPv4 port if present (e.g. "1.2.3.4:5678")
  const ipv4PortMatch = candidate.match(/^(\d{1,3}(?:\.\d{1,3}){3}):\d+$/);
  const ipOnly = ipv4PortMatch ? ipv4PortMatch[1] : candidate;
  return net.isIP(ipOnly) !== 0 ? ipOnly : null;
}

/**
 * Extract client IP address from Next.js Request respecting trusted proxy configuration.
 * Never trusts client-supplied X-Forwarded-For / X-Real-IP unless TRUST_PROXY=true
 * (or running on verified Vercel platform edge).
 * @param {Request} request
 * @returns {string}
 */
export function getClientIp(request) {
  if (!request) return '127.0.0.1';

  const runtimeIp = extractValidIp(request.ip);
  const trustProxy = Boolean(ENV.SECURITY?.TRUSTED_PROXY);

  if (!trustProxy) {
    return runtimeIp || 'untrusted-proxy-client';
  }

  // On Vercel, prefer platform-managed x-vercel-forwarded-for before generic x-forwarded-for
  const vercelForwarded = request.headers.get('x-vercel-forwarded-for');
  if (vercelForwarded) {
    const valid = extractValidIp(vercelForwarded.split(',')[0]);
    if (valid) return valid;
  }

  const cfConnectingIp = request.headers.get('cf-connecting-ip');
  if (cfConnectingIp) {
    const valid = extractValidIp(cfConnectingIp);
    if (valid) return valid;
  }

  const forwarded = request.headers.get('x-forwarded-for');
  if (forwarded) {
    const parts = forwarded.split(',').map((p) => p.trim()).filter(Boolean);
    const trustedHops = Math.max(1, ENV.SECURITY?.TRUSTED_PROXY_HOPS || 1);
    const targetIndex = Math.max(0, parts.length - trustedHops);
    const valid = extractValidIp(parts[targetIndex]) || extractValidIp(parts[0]);
    if (valid) return valid;
  }

  const realIp = extractValidIp(request.headers.get('x-real-ip'));
  if (realIp) return realIp;

  return runtimeIp || 'unknown-client';
}
