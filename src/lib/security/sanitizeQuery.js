import { OperationalError } from '../errors/apiHandler.js';

export const MAX_SEARCH_LENGTH = 80;

/**
 * Escape special regular expression characters so user search input
 * cannot trigger ReDoS or regex injection in MongoDB queries.
 * @param {string} input
 * @returns {string}
 */
export function escapeRegex(input) {
  return String(input).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Validate and sanitize search query strings.
 * Rejects excessively long queries (> 80 chars) to prevent query abuse.
 * @param {string|null|undefined} rawSearch
 * @returns {string|null}
 */
export function sanitizeSearchQuery(rawSearch) {
  if (rawSearch === null || rawSearch === undefined) return null;
  if (typeof rawSearch !== 'string') {
    throw new OperationalError('অনুসন্ধান শব্দ সঠিক নয়।', 400);
  }
  const trimmed = rawSearch.trim();
  if (!trimmed) return null;
  if (trimmed.length > MAX_SEARCH_LENGTH) {
    throw new OperationalError(
      `অনুসন্ধানের শব্দ সর্বাধিক ${MAX_SEARCH_LENGTH} অক্ষরের মধ্যে হতে হবে।`,
      400
    );
  }
  return trimmed;
}

/**
 * Strictly parse pagination parameters.
 * Guarantees `limit` is in [1, maxLimit] (never 0 or NaN which would cause unbounded DB scans)
 * and `skip` is in [0, maxSkip].
 */
export function parsePagination({
  limit,
  skip,
  defaultLimit = 50,
  maxLimit = 100,
  maxSkip = 10000
} = {}) {
  let safeLimit = defaultLimit;
  if (limit !== undefined && limit !== null && limit !== '') {
    const parsed = typeof limit === 'number' ? limit : Number(limit);
    if (!Number.isInteger(parsed) || parsed < 1 || parsed > maxLimit) {
      throw new OperationalError(
        `প্যাজিনেশন limit অবশ্যই ১ থেকে ${maxLimit} এর মধ্যে পূর্ণসংখ্যা হতে হবে।`,
        400
      );
    }
    safeLimit = parsed;
  }

  let safeSkip = 0;
  if (skip !== undefined && skip !== null && skip !== '') {
    const parsed = typeof skip === 'number' ? skip : Number(skip);
    if (!Number.isInteger(parsed) || parsed < 0 || parsed > maxSkip) {
      throw new OperationalError(
        `প্যাজিনেশন skip অবশ্যই ০ থেকে ${maxSkip} এর মধ্যে পূর্ণসংখ্যা হতে হবে।`,
        400
      );
    }
    safeSkip = parsed;
  }

  return { limit: safeLimit, skip: safeSkip };
}

/**
 * Validate optional price range bounds.
 */
export function validatePriceRange(minPrice, maxPrice) {
  let min = null;
  let max = null;

  if (minPrice !== undefined && minPrice !== null && minPrice !== '') {
    const n = Number(minPrice);
    if (!Number.isFinite(n) || n < 0 || n > 10000000) {
      throw new OperationalError('ন্যূনতম মূল্য সঠিক নয়।', 400);
    }
    min = n;
  }

  if (maxPrice !== undefined && maxPrice !== null && maxPrice !== '') {
    const n = Number(maxPrice);
    if (!Number.isFinite(n) || n < 0 || n > 10000000) {
      throw new OperationalError('সর্বোচ্চ মূল্য সঠিক নয়।', 400);
    }
    max = n;
  }

  if (min !== null && max !== null && min > max) {
    throw new OperationalError('ন্যূনতম মূল্য সর্বোচ্চ মূল্যের চেয়ে বেশি হতে পারবে না।', 400);
  }

  return { minPrice: min, maxPrice: max };
}
