import crypto from 'node:crypto';
import { SignJWT, jwtVerify } from 'jose';
import { ENV } from '../config/env.js';

export const ORDER_VIEW_COOKIE_NAME = 'phulkini_order_view';
const ISSUER = 'phulkini:auth';
const ORDER_VIEW_AUDIENCE = 'phulkini:order-view';

function getOrderViewSecretKey() {
  return crypto.createHmac('sha256', ENV.AUTH.SECRET).update('phulkini:order-view-jwt:v1').digest();
}

/**
 * Normalize a Bangladeshi phone number to canonical 11-digit 01XXXXXXXXX form when possible,
 * or digits-only form for comparison.
 * @param {string} phone
 * @returns {string}
 */
export function normalizePhone(phone) {
  if (!phone || typeof phone !== 'string') return '';
  const digits = phone.replace(/[^0-9]/g, '');
  if (digits.length === 13 && digits.startsWith('8801')) {
    return digits.slice(2);
  }
  if (digits.length === 14 && digits.startsWith('008801')) {
    return digits.slice(4);
  }
  if (digits.length === 10 && digits.startsWith('1')) {
    return `0${digits}`;
  }
  return digits;
}

/**
 * Generate a high-entropy 256-bit guest order access token and its SHA-256 hash.
 * Raw token is returned to the caller once; only the hash is persisted in MongoDB.
 */
export function generateOrderAccessToken() {
  const rawToken = crypto.randomBytes(32).toString('hex');
  const tokenHash = hashOrderAccessToken(rawToken);
  return { rawToken, tokenHash };
}

/**
 * Hash an order access token using SHA-256.
 * @param {string} rawToken
 * @returns {string}
 */
export function hashOrderAccessToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken).digest('hex');
}

/**
 * Timing-safe verification of a guest order access token against stored SHA-256 hash.
 * @param {string} rawToken
 * @param {string} storedHash
 * @returns {boolean}
 */
export function verifyOrderAccessTokenHash(rawToken, storedHash) {
  if (
    !rawToken ||
    typeof rawToken !== 'string' ||
    !storedHash ||
    typeof storedHash !== 'string' ||
    !/^[a-f0-9]{64}$/i.test(rawToken) ||
    !/^[a-f0-9]{64}$/i.test(storedHash)
  ) {
    return false;
  }

  const computedBuf = Buffer.from(hashOrderAccessToken(rawToken), 'hex');
  const storedBuf = Buffer.from(storedHash, 'hex');

  if (computedBuf.length !== storedBuf.length) {
    return false;
  }

  return crypto.timingSafeEqual(computedBuf, storedBuf);
}

/**
 * Sign a short-lived HttpOnly order-view token scoped strictly to a single order.
 * Used across checkout / verified SSLCOMMERZ callback redirects.
 */
export async function signOrderViewToken({ orderId, orderNumber }) {
  if (!orderId || !orderNumber) {
    throw new Error('orderId and orderNumber are required for order view token');
  }

  return await new SignJWT({
    purpose: 'order_access',
    orderId: String(orderId),
    orderNumber: String(orderNumber).toUpperCase()
  })
    .setProtectedHeader({ alg: 'HS256', typ: 'JWT' })
    .setIssuer(ISSUER)
    .setAudience(ORDER_VIEW_AUDIENCE)
    .setIssuedAt()
    .setExpirationTime('24h')
    .sign(getOrderViewSecretKey());
}

/**
 * Verify a signed order-view cookie token.
 * @param {string} token
 * @returns {Promise<{ orderId: string, orderNumber: string } | null>}
 */
export async function verifyOrderViewToken(token) {
  if (!token || typeof token !== 'string') return null;

  try {
    const { payload } = await jwtVerify(token, getOrderViewSecretKey(), {
      issuer: ISSUER,
      audience: ORDER_VIEW_AUDIENCE
    });

    if (payload?.purpose !== 'order_access' || !payload?.orderId || !payload?.orderNumber) {
      return null;
    }

    return {
      orderId: String(payload.orderId),
      orderNumber: String(payload.orderNumber).toUpperCase()
    };
  } catch {
    return null;
  }
}
