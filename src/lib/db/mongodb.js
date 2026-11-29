import mongoose from 'mongoose';
import { ENV } from '../config/env.js';

const MONGODB_URI = ENV.DATABASE.MONGODB_URI;

/**
 * Global cache across hot reloads in development and serverless invocations
 */
let cached = global.mongoose;

if (!cached) {
  cached = global.mongoose = {
    conn: null,
    promise: null,
    lastError: null,
    lastAttemptTime: 0
  };
}

// Circuit breaker cooldown: 15s in dev, 30s in prod
const RETRY_COOLDOWN_MS = process.env.NODE_ENV === 'production' ? 30000 : 15000;

export async function connectToDatabase() {
  // Server-only development shortcut: fast-path fallback when local database is offline or mock mode requested
  if (process.env.NODE_ENV !== 'production' && process.env.MOCK_DATABASE === 'true') {
    throw new Error('MOCK_DATABASE is active in development. Using static fallback data.');
  }

  if (cached.conn && mongoose.connection.readyState === 1) {
    return cached.conn;
  }

  // Circuit breaker: Fail fast if recently timed out to prevent request pileup & server freeze
  const now = Date.now();
  if (cached.lastError && (now - cached.lastAttemptTime < RETRY_COOLDOWN_MS)) {
    throw new Error(`[DB Circuit Breaker] Database offline: ${cached.lastError}`);
  }

  if (!cached.promise) {
    const opts = {
      bufferCommands: false,
      maxPoolSize: 5,
      serverSelectionTimeoutMS: process.env.NODE_ENV === 'production' ? 5000 : 2500,
      connectTimeoutMS: 5000,
      socketTimeoutMS: 20000,
      autoIndex: process.env.NODE_ENV !== 'production'
    };

    cached.lastAttemptTime = now;

    cached.promise = mongoose
      .connect(MONGODB_URI, opts)
      .then((mongooseInstance) => {
        cached.lastError = null;
        return mongooseInstance;
      })
      .catch((err) => {
        cached.promise = null;
        cached.conn = null;
        cached.lastError = err.message;
        cached.lastAttemptTime = Date.now();
        console.error('❌ MongoDB Connection Error:', err.message);
        throw err;
      });
  }

  try {
    cached.conn = await cached.promise;
    return cached.conn;
  } catch (e) {
    cached.promise = null;
    cached.conn = null;
    throw e;
  }
}

export default connectToDatabase;
