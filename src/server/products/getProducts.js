import connectToDatabase from '../../lib/db/mongodb.js';
import Product from '../../models/Product.js';
import cache from '../../lib/redis/redis.js';
import {
  escapeRegex,
  sanitizeSearchQuery,
  parsePagination,
  validatePriceRange
} from '../../lib/security/sanitizeQuery.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';

const ALLOWED_SORTS = {
  popular: { isBestseller: -1, createdAt: -1 },
  'price-low': { price: 1 },
  'price-high': { price: -1 },
  rating: { rating: -1 },
  new: { createdAt: -1 }
};

const FILTER_SLUG_REGEX = /^[a-z0-9_-]{1,50}$/i;

export async function getProducts({
  category = null,
  occasion = null,
  search = null,
  minPrice = null,
  maxPrice = null,
  inStockOnly = false,
  sortBy = 'popular',
  limit = 50,
  skip = 0
} = {}) {
  const safeSearch = sanitizeSearchQuery(search);
  const pagination = parsePagination({ limit, skip, defaultLimit: 50, maxLimit: 100 });
  const priceRange = validatePriceRange(minPrice, maxPrice);

  const safeSortKey = typeof sortBy === 'string' && sortBy.trim() ? sortBy.trim() : 'popular';
  if (!Object.prototype.hasOwnProperty.call(ALLOWED_SORTS, safeSortKey)) {
    throw new OperationalError('অবৈধ সর্টিং অপশন নির্বাচন করা হয়েছে।', 400);
  }

  if (category && category !== 'all') {
    if (typeof category !== 'string' || !FILTER_SLUG_REGEX.test(category.trim())) {
      throw new OperationalError('অবৈধ ক্যাটাগরি ফিল্টার।', 400);
    }
  }

  if (occasion && occasion !== 'all') {
    if (typeof occasion !== 'string' || !FILTER_SLUG_REGEX.test(occasion.trim())) {
      throw new OperationalError('অবৈধ উপলক্ষ ফিল্টার।', 400);
    }
  }

  try {
    await connectToDatabase();
  } catch {
    throw new OperationalError('পণ্য তালিকা লোড করতে ডাটাবেজ সংযোগে সমস্যা হয়েছে। অনুগ্রহ করে পরে চেষ্টা করুন।', 503);
  }

  const query = { isAvailable: true };

  if (category && category !== 'all') {
    query.category = category.trim().toLowerCase();
  }

  if (occasion && occasion !== 'all') {
    query.occasions = occasion.trim().toLowerCase();
  }

  if (inStockOnly) {
    query.stock = { $gt: 0 };
  }

  if (priceRange.minPrice !== null || priceRange.maxPrice !== null) {
    query.price = {};
    if (priceRange.minPrice !== null) query.price.$gte = priceRange.minPrice;
    if (priceRange.maxPrice !== null) query.price.$lte = priceRange.maxPrice;
  }

  if (safeSearch) {
    const escaped = escapeRegex(safeSearch);
    const regex = new RegExp(escaped, 'i');
    query.$or = [
      { name: regex },
      { englishName: regex },
      { categoryName: regex },
      { shortDescription: regex },
      { tags: regex }
    ];
  }

  const sort = ALLOWED_SORTS[safeSortKey];
  const cacheKey = `products:${JSON.stringify({
    category: query.category || null,
    occasion: query.occasions || null,
    search: safeSearch,
    minPrice: priceRange.minPrice,
    maxPrice: priceRange.maxPrice,
    inStockOnly: Boolean(inStockOnly),
    sortBy: safeSortKey,
    limit: pagination.limit,
    skip: pagination.skip
  })}`;

  const cachedData = await cache.get(cacheKey);
  if (cachedData) {
    return cachedData;
  }

  const [products, totalCount] = await Promise.all([
    Product.find(query).sort(sort).skip(pagination.skip).limit(pagination.limit).lean(),
    Product.countDocuments(query)
  ]);

  const result = {
    products: products.map((p) => ({
      ...p,
      id: p._id.toString()
    })),
    total: totalCount,
    fromFallback: false
  };

  await cache.set(cacheKey, result, 120);
  return result;
}
