/**
 * Strict Environment Configuration Manager for Phul Kini v2
 * Validates required environment variables and ensures zero silent fallback secrets in production.
 */

const isProduction = process.env.NODE_ENV === 'production';

// Detect build phase reliably across Next.js worker threads and CI/CD environments
const isBuilding =
  process.env.NEXT_PHASE === 'phase-production-build' ||
  process.env.npm_lifecycle_event === 'build' ||
  process.env.NEXT_IS_EXPORT_WORKER === 'true' ||
  (typeof process.argv !== 'undefined' &&
    process.argv.some(
      (arg) => typeof arg === 'string' && (arg.includes('next') || arg.includes('build'))
    ));

const isBuildPhase = isBuilding;

const KNOWN_WEAK_OR_EXAMPLE_SECRETS = new Set([
  'phulkini_super_secret_jwt_key_2026_change_in_production',
  'phulkini_development_jwt_secret_must_be_over_32_characters_long',
  'phulkini_cron_secret_key_2026',
  'changeme',
  'secret',
  'your_secret_here',
  'admin123'
]);

const KNOWN_PLACEHOLDER_VALUES = new Set([
  '123456789012345',
  'your_cloudinary_api_secret_here',
  'phulkinitest',
  'phulkinitest@ssl'
]);

export function isWeakSecret(secret) {
  if (!secret || typeof secret !== 'string') return true;
  const trimmed = secret.trim();
  if (trimmed.length < 32) return true;
  if (KNOWN_WEAK_OR_EXAMPLE_SECRETS.has(trimmed)) return true;
  if (new Set(trimmed).size < 10) return true;
  return false;
}

/**
 * Validate production environment configuration.
 * Accepts an env dictionary so tests can validate without mutating process.env.
 * Throws on missing, weak, or unsafe production configuration.
 */
export function validateProductionConfig(envMap = process.env) {
  const errors = [];

  if (!envMap.MONGODB_URI || !String(envMap.MONGODB_URI).trim()) {
    errors.push('MONGODB_URI is required in production.');
  }

  if (isWeakSecret(envMap.AUTH_SECRET)) {
    errors.push('AUTH_SECRET must be a strong, non-default secret of at least 32 characters in production.');
  }

  if (envMap.PAYMENT_SIMULATION === 'true') {
    errors.push('PAYMENT_SIMULATION is strictly prohibited in production.');
  }

  if (envMap.MOCK_DATABASE === 'true') {
    errors.push('MOCK_DATABASE is strictly prohibited in production.');
  }

  const appUrl = String(envMap.NEXT_PUBLIC_APP_URL || '').trim();
  if (!appUrl) {
    errors.push('NEXT_PUBLIC_APP_URL is required in production.');
  } else if (!appUrl.startsWith('https://') && envMap.ALLOW_INSECURE_LOCAL_PROD !== 'true') {
    errors.push('NEXT_PUBLIC_APP_URL must use https:// in production.');
  }

  const storeId = String(envMap.SSLCOMMERZ_STORE_ID || '').trim();
  const storePass = String(envMap.SSLCOMMERZ_STORE_PASSWORD || '').trim();
  if (!storeId || !storePass) {
    errors.push('SSLCOMMERZ_STORE_ID and SSLCOMMERZ_STORE_PASSWORD are required in production.');
  } else if (
    envMap.SSLCOMMERZ_IS_LIVE === 'true' &&
    (KNOWN_PLACEHOLDER_VALUES.has(storeId) || KNOWN_PLACEHOLDER_VALUES.has(storePass))
  ) {
    errors.push('Live SSLCOMMERZ credentials cannot use sandbox placeholder values.');
  }

  const cloudName = String(envMap.CLOUDINARY_CLOUD_NAME || envMap.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME || '').trim();
  const cloudKey = String(envMap.CLOUDINARY_API_KEY || '').trim();
  const cloudSecret = String(envMap.CLOUDINARY_API_SECRET || '').trim();
  if (!cloudName || !cloudKey || !cloudSecret || KNOWN_PLACEHOLDER_VALUES.has(cloudKey) || KNOWN_PLACEHOLDER_VALUES.has(cloudSecret)) {
    errors.push('Valid Cloudinary production credentials (CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET) are required.');
  }

  const cronSecret = String(envMap.CRON_SECRET || '').trim();
  if (!cronSecret || cronSecret.length < 24 || KNOWN_WEAK_OR_EXAMPLE_SECRETS.has(cronSecret)) {
    errors.push('CRON_SECRET must be at least 24 non-default characters in production.');
  }

  if (errors.length > 0) {
    throw new Error(`[CRITICAL PRODUCTION CONFIG ERROR] ${errors.join(' ')}`);
  }

  return true;
}

/**
 * Get a required environment variable. Throws an error if missing.
 * @param {string} key
 * @param {string} [defaultValue] - Only permitted in non-production environments
 * @returns {string}
 */
export function getRequiredEnv(key, defaultValue = undefined) {
  const value = process.env[key];

  if (value !== undefined && value !== '') {
    return value;
  }

  // During build phase or non-production, allow defaultValue or empty fallback so bundlers don't crash
  if ((!isProduction || isBuildPhase) && defaultValue !== undefined) {
    return defaultValue;
  }

  if (isBuildPhase) {
    return '';
  }

  throw new Error(`[CRITICAL CONFIG ERROR] Required environment variable "${key}" is missing or empty.`);
}

/**
 * Get an optional environment variable with a default value.
 * @param {string} key
 * @param {string} [defaultValue]
 * @returns {string}
 */
export function getOptionalEnv(key, defaultValue = '') {
  const value = process.env[key];
  return value !== undefined && value !== '' ? value : defaultValue;
}

// ----------------------------------------------------
// Categorized Configuration Object
// ----------------------------------------------------

export const ENV = {
  NODE_ENV: process.env.NODE_ENV || 'development',
  IS_PRODUCTION: isProduction,

  APP: {
    URL: getOptionalEnv('NEXT_PUBLIC_APP_URL', isProduction ? '' : 'http://localhost:3000'),
    PORT: parseInt(getOptionalEnv('PORT', '3000'), 10)
  },

  DATABASE: {
    MONGODB_URI: getRequiredEnv('MONGODB_URI', 'mongodb://127.0.0.1:27017/phul_kini'),
    MONGODB_DB: getOptionalEnv('MONGODB_DB', 'phul_kini')
  },

  AUTH: {
    SECRET: getRequiredEnv(
      'AUTH_SECRET',
      isProduction ? undefined : 'phulkini_development_jwt_secret_must_be_over_32_characters_long'
    ),
    TOKEN_EXPIRES_IN: getOptionalEnv('AUTH_TOKEN_EXPIRES_IN', '7d'),
    COOKIE_NAME: 'phulkini_auth_token'
  },

  PAYMENTS: {
    SSLCOMMERZ_STORE_ID: getOptionalEnv('SSLCOMMERZ_STORE_ID', ''),
    SSLCOMMERZ_STORE_PASSWORD: getOptionalEnv('SSLCOMMERZ_STORE_PASSWORD', ''),
    SSLCOMMERZ_IS_LIVE: getOptionalEnv('SSLCOMMERZ_IS_LIVE', 'false') === 'true',
    PAYMENT_SIMULATION:
      !isProduction &&
      process.env.VERCEL_ENV !== 'production' &&
      getOptionalEnv('PAYMENT_SIMULATION', 'false') === 'true'
  },

  CLOUDINARY: {
    CLOUD_NAME: getOptionalEnv('CLOUDINARY_CLOUD_NAME', getOptionalEnv('NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME', '')),
    API_KEY: getOptionalEnv('CLOUDINARY_API_KEY', ''),
    API_SECRET: getOptionalEnv('CLOUDINARY_API_SECRET', ''),
    UPLOAD_FOLDER: 'phulkini_products'
  },

  REDIS: {
    URL: getOptionalEnv('REDIS_URL', '')
  },

  SECURITY: {
    TRUSTED_PROXY: getOptionalEnv('TRUST_PROXY', process.env.VERCEL ? 'true' : 'false') === 'true',
    TRUSTED_PROXY_HOPS: parseInt(getOptionalEnv('TRUSTED_PROXY_HOPS', '1'), 10),
    RATE_LIMIT_FAIL_CLOSED: getOptionalEnv('RATE_LIMIT_FAIL_CLOSED', 'false') === 'true'
  },

  CRON: {
    SECRET: getOptionalEnv('CRON_SECRET', '')
  }
};

// Always forbid simulation & mock DB in production (even during build)
if (isProduction && (process.env.PAYMENT_SIMULATION === 'true' || process.env.MOCK_DATABASE === 'true')) {
  throw new Error('[CRITICAL SECURITY ERROR] PAYMENT_SIMULATION and MOCK_DATABASE are strictly prohibited in production.');
}

// Validate entropy of AUTH_SECRET immediately
if (isWeakSecret(ENV.AUTH.SECRET)) {
  if (isProduction && !isBuildPhase) {
    throw new Error('[CRITICAL SECURITY ERROR] AUTH_SECRET is weak, default, or shorter than 32 characters.');
  } else {
    console.warn('⚠️ [SECURITY WARNING] AUTH_SECRET is missing, weak, or using an example value. Rotate before production.');
  }
}

// Full runtime validation in production (skipped only during static build phase or local test runner)
if (isProduction && !isBuildPhase && process.env.SKIP_RUNTIME_ENV_CHECK !== 'true') {
  validateProductionConfig(process.env);
}

export default ENV;
