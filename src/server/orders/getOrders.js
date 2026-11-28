import connectToDatabase from '../../lib/db/mongodb.js';
import Order from '../../models/Order.js';
import {
  escapeRegex,
  sanitizeSearchQuery,
  parsePagination
} from '../../lib/security/sanitizeQuery.js';

export async function getOrders({
  status = null,
  search = null,
  limit = 50,
  skip = 0
} = {}) {
  const safeSearch = sanitizeSearchQuery(search);
  const pagination = parsePagination({ limit, skip, defaultLimit: 50, maxLimit: 100 });

  await connectToDatabase();

  const query = {};

  if (status && status !== 'ALL') {
    query.status = String(status).trim();
  }

  if (safeSearch) {
    const escaped = escapeRegex(safeSearch);
    const regex = new RegExp(escaped, 'i');
    query.$or = [
      { orderNumber: regex },
      { 'customer.name': regex },
      { 'customer.phone': regex }
    ];
  }

  const [orders, total] = await Promise.all([
    Order.find(query).sort({ createdAt: -1 }).skip(pagination.skip).limit(pagination.limit).lean(),
    Order.countDocuments(query)
  ]);

  return {
    orders: orders.map((o) => {
      const { accessTokenHash, idempotencyKey, ...safeOrder } = o;
      return {
        ...safeOrder,
        id: o._id.toString()
      };
    }),
    total
  };
}
