import connectToDatabase from '../../lib/db/mongodb.js';
import Order from '../../models/Order.js';
import { ORDER_STATUS, PAYMENT_STATUS, ONLINE_PAYMENT_METHODS } from './stateMachine.js';
import { failPendingPaymentOrder } from '../payments/sslcommerz.js';

/**
 * Release inventory and coupons for abandoned PENDING_PAYMENT orders whose
 * payment window (expiresAt) has elapsed.
 * Uses failPendingPaymentOrder so each expired order is cancelled atomically and
 * can never overwrite an order that was concurrently paid.
 */
export async function releaseExpiredPendingOrders({
  limit = 50,
  now = new Date(),
  orderModel = Order,
  productModel = undefined,
  couponModel = undefined,
  connectFn = connectToDatabase
} = {}) {
  await connectFn();

  const expiredOrders = await orderModel
    .find({
      status: ORDER_STATUS.PENDING_PAYMENT,
      'payment.status': PAYMENT_STATUS.PENDING,
      'payment.method': { $in: ONLINE_PAYMENT_METHODS },
      expiresAt: { $ne: null, $lte: now }
    })
    .select('orderNumber')
    .limit(Math.min(100, Math.max(1, limit)))
    .lean();

  let cancelledCount = 0;

  for (const ord of expiredOrders) {
    const res = await failPendingPaymentOrder({
      orderNumber: ord.orderNumber,
      note: 'নির্ধারিত সময়ের মধ্যে অনলাইন পেমেন্ট সম্পন্ন না হওয়ায় অর্ডার স্বয়ংক্রিয়ভাবে বাতিল হয়েছে',
      updatedBy: 'EXPIRY_SWEEP',
      orderModel,
      productModel,
      couponModel
    });
    if (res.updated) {
      cancelledCount += 1;
    }
  }

  return {
    scanned: expiredOrders.length,
    cancelled: cancelledCount
  };
}
