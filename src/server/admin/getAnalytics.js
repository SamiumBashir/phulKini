import connectToDatabase from '../../lib/db/mongodb.js';
import Order from '../../models/Order.js';
import Product from '../../models/Product.js';
import User from '../../models/User.js';
import { ORDER_STATUS, PAYMENT_STATUS } from '../orders/stateMachine.js';

/**
 * Authoritative Revenue Policy:
 * - Paid Revenue (`totalRevenue`): Strictly sums orders with `payment.status === 'PAID'`
 *   and `status` NOT in `['CANCELLED', 'REFUNDED']`.
 *   - Online gateway orders (`bkash`, `nagad`, `card`) count only after verified SSLCOMMERZ confirmation.
 *   - COD orders count in `totalRevenue` only after delivery (`DELIVERED` -> `payment.status = 'PAID'`).
 *   - `PENDING_PAYMENT`, `FAILED`, `CANCELLED`, and `REFUNDED` orders are excluded.
 * - Pending COD Revenue (`pendingCodRevenue`): Tracked separately for active non-cancelled/non-delivered
 *   COD orders (`payment.method === 'cod'`, `payment.status === 'UNPAID'`) so cash receivable is visible
 *   without inflating collected revenue.
 */
export function buildPaidRevenueMatch() {
  return {
    'payment.status': PAYMENT_STATUS.PAID,
    status: { $nin: [ORDER_STATUS.CANCELLED, ORDER_STATUS.REFUNDED] }
  };
}

export function buildPendingCodMatch() {
  return {
    'payment.method': 'cod',
    'payment.status': PAYMENT_STATUS.UNPAID,
    status: {
      $in: [
        ORDER_STATUS.CONFIRMED,
        ORDER_STATUS.PROCESSING,
        ORDER_STATUS.READY_FOR_DELIVERY,
        ORDER_STATUS.OUT_FOR_DELIVERY
      ]
    }
  };
}

/**
 * Compute authoritative analytics summary from an in-memory order array
 * (shared policy definition for pure unit tests and documentation parity).
 */
export function calculateRevenueFromOrders(orders = []) {
  let totalRevenue = 0;
  let pendingCodRevenue = 0;

  for (const ord of orders) {
    const total = Number(ord?.pricing?.total || 0);
    const status = ord?.status;
    const payStatus = ord?.payment?.status;
    const payMethod = ord?.payment?.method;

    if (
      payStatus === PAYMENT_STATUS.PAID &&
      status !== ORDER_STATUS.CANCELLED &&
      status !== ORDER_STATUS.REFUNDED
    ) {
      totalRevenue += total;
    } else if (
      payMethod === 'cod' &&
      payStatus === PAYMENT_STATUS.UNPAID &&
      [
        ORDER_STATUS.CONFIRMED,
        ORDER_STATUS.PROCESSING,
        ORDER_STATUS.READY_FOR_DELIVERY,
        ORDER_STATUS.OUT_FOR_DELIVERY
      ].includes(status)
    ) {
      pendingCodRevenue += total;
    }
  }

  return { totalRevenue, pendingCodRevenue };
}

export async function getAdminAnalytics() {
  await connectToDatabase();

  const [
    totalOrders,
    pendingOrders,
    processingOrders,
    deliveredOrders,
    cancelledOrders,
    totalProducts,
    lowStockProducts,
    totalCustomers,
    recentOrders,
    paidSalesData,
    pendingCodData
  ] = await Promise.all([
    Order.countDocuments(),
    Order.countDocuments({ status: { $in: [ORDER_STATUS.PENDING_PAYMENT, ORDER_STATUS.CONFIRMED] } }),
    Order.countDocuments({
      status: {
        $in: [
          ORDER_STATUS.PROCESSING,
          ORDER_STATUS.READY_FOR_DELIVERY,
          ORDER_STATUS.OUT_FOR_DELIVERY
        ]
      }
    }),
    Order.countDocuments({ status: ORDER_STATUS.DELIVERED }),
    Order.countDocuments({ status: { $in: [ORDER_STATUS.CANCELLED, ORDER_STATUS.REFUNDED] } }),
    Product.countDocuments({ isAvailable: true }),
    Product.countDocuments({ stock: { $lte: 5 } }),
    User.countDocuments({ role: 'CUSTOMER' }),
    Order.find().sort({ createdAt: -1 }).limit(10).lean(),
    Order.aggregate([
      { $match: buildPaidRevenueMatch() },
      { $group: { _id: null, totalRevenue: { $sum: '$pricing.total' } } }
    ]),
    Order.aggregate([
      { $match: buildPendingCodMatch() },
      { $group: { _id: null, pendingCodRevenue: { $sum: '$pricing.total' } } }
    ])
  ]);

  const totalRevenue = paidSalesData[0]?.totalRevenue || 0;
  const pendingCodRevenue = pendingCodData[0]?.pendingCodRevenue || 0;

  return {
    stats: {
      totalRevenue,
      pendingCodRevenue,
      codRevenuePolicy: 'COD orders are counted in totalRevenue upon delivery (payment.status=PAID); active undelivered COD orders appear in pendingCodRevenue.',
      totalOrders,
      pendingOrders,
      processingOrders,
      deliveredOrders,
      cancelledOrders,
      totalProducts,
      lowStockProducts,
      totalCustomers
    },
    recentOrders: recentOrders.map((o) => {
      const { accessTokenHash, idempotencyKey, ...safeOrder } = o;
      return {
        ...safeOrder,
        id: o._id.toString()
      };
    })
  };
}
