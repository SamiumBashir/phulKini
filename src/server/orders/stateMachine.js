import Order from '../../models/Order.js';
import Product from '../../models/Product.js';
import Coupon from '../../models/Coupon.js';
import cache from '../../lib/redis/redis.js';
import mongoose from 'mongoose';

export const ORDER_STATUS = {
  PENDING_PAYMENT: 'PENDING_PAYMENT',
  CONFIRMED: 'CONFIRMED',
  PROCESSING: 'PROCESSING',
  READY_FOR_DELIVERY: 'READY_FOR_DELIVERY',
  OUT_FOR_DELIVERY: 'OUT_FOR_DELIVERY',
  DELIVERED: 'DELIVERED',
  CANCELLED: 'CANCELLED',
  REFUNDED: 'REFUNDED'
};

export const PAYMENT_STATUS = {
  UNPAID: 'UNPAID',
  PENDING: 'PENDING',
  PAID: 'PAID',
  FAILED: 'FAILED',
  REFUNDED: 'REFUNDED'
};

export const ONLINE_PAYMENT_METHODS = ['bkash', 'nagad', 'card'];

export const VALID_ORDER_TRANSITIONS = {
  [ORDER_STATUS.PENDING_PAYMENT]: [ORDER_STATUS.CONFIRMED, ORDER_STATUS.CANCELLED],
  [ORDER_STATUS.CONFIRMED]: [ORDER_STATUS.PROCESSING, ORDER_STATUS.CANCELLED],
  [ORDER_STATUS.PROCESSING]: [ORDER_STATUS.READY_FOR_DELIVERY, ORDER_STATUS.CANCELLED],
  [ORDER_STATUS.READY_FOR_DELIVERY]: [ORDER_STATUS.OUT_FOR_DELIVERY, ORDER_STATUS.CANCELLED],
  [ORDER_STATUS.OUT_FOR_DELIVERY]: [ORDER_STATUS.DELIVERED, ORDER_STATUS.CANCELLED],
  [ORDER_STATUS.DELIVERED]: [ORDER_STATUS.REFUNDED],
  [ORDER_STATUS.CANCELLED]: [],
  [ORDER_STATUS.REFUNDED]: []
};

export const VALID_PAYMENT_TRANSITIONS = {
  [PAYMENT_STATUS.UNPAID]: [PAYMENT_STATUS.PAID, PAYMENT_STATUS.FAILED],
  [PAYMENT_STATUS.PENDING]: [PAYMENT_STATUS.PAID, PAYMENT_STATUS.FAILED, PAYMENT_STATUS.UNPAID],
  [PAYMENT_STATUS.PAID]: [PAYMENT_STATUS.REFUNDED],
  [PAYMENT_STATUS.FAILED]: [PAYMENT_STATUS.PENDING, PAYMENT_STATUS.UNPAID],
  [PAYMENT_STATUS.REFUNDED]: []
};

/**
 * Validate order state transition (strictly rejects no-op self-transitions on terminal states)
 */
export function canTransitionOrder(currentStatus, targetStatus) {
  if (!currentStatus || !targetStatus) return false;
  if (currentStatus === targetStatus) return false;
  const allowed = VALID_ORDER_TRANSITIONS[currentStatus] || [];
  return allowed.includes(targetStatus);
}

/**
 * Validate payment state transition
 */
export function canTransitionPayment(currentStatus, targetStatus) {
  if (!currentStatus || !targetStatus) return false;
  if (currentStatus === targetStatus) return false;
  const allowed = VALID_PAYMENT_TRANSITIONS[currentStatus] || [];
  return allowed.includes(targetStatus);
}

/**
 * Atomically release reserved inventory for an order exactly once.
 * Uses conditional atomic update on Order (`inventoryReserved: true, inventoryReleased: false`)
 * so concurrent cancellation/expiry/callback calls can never double-restock.
 *
 * @param {Object|string} orderOrId - Mongoose Order document or ObjectId/string
 * @param {Object} [options]
 * @param {Object} [options.session] - Optional Mongoose ClientSession for transactions
 * @param {Object} [options.orderModel] - Injectable model for testing
 * @param {Object} [options.productModel] - Injectable model for testing
 * @returns {Promise<{ released: boolean, restockedItems: number }>}
 */
export async function releaseOrderInventory(orderOrId, options = {}) {
  const {
    session = null,
    orderModel = Order,
    productModel = Product
  } = options;

  const orderId = typeof orderOrId === 'object' && orderOrId !== null
    ? orderOrId._id || orderOrId.id
    : orderOrId;

  if (!orderId) return { released: false, restockedItems: 0 };

  const claimedOrder = await orderModel.findOneAndUpdate(
    {
      _id: orderId,
      inventoryReserved: true,
      inventoryReleased: false
    },
    {
      $set: {
        inventoryReleased: true,
        inventoryReserved: false
      }
    },
    { new: true, session }
  );

  if (!claimedOrder) {
    return { released: false, restockedItems: 0 };
  }

  let restockedItems = 0;

  for (const item of claimedOrder.items || []) {
    if (item.productId && mongoose.Types.ObjectId.isValid(item.productId)) {
      const updated = await productModel.findByIdAndUpdate(
        item.productId,
        { $inc: { stock: item.quantity } },
        { new: true, session }
      );

      if (updated) {
        restockedItems += 1;
        if (updated.isAvailable && updated.stock > 0 && !updated.inStock) {
          await productModel.updateOne(
            { _id: updated._id, isAvailable: true, stock: { $gt: 0 } },
            { $set: { inStock: true } },
            { session }
          );
        }
      }
    }
  }

  // Keep in-memory document synced if caller passed a Mongoose document
  if (typeof orderOrId === 'object' && orderOrId !== null) {
    orderOrId.inventoryReleased = true;
    orderOrId.inventoryReserved = false;
  }

  if (restockedItems > 0) {
    await cache.delByPrefix('products:').catch(() => {});
  }

  return { released: true, restockedItems };
}

/**
 * Atomically rollback coupon usage count for an order exactly once.
 * Uses conditional atomic update on Order (`couponReleased: false`)
 * so duplicate callbacks or repeated cancellations cannot decrement usedCount multiple times.
 *
 * @param {Object|string} orderOrId - Mongoose Order document or ObjectId/string
 * @param {Object} [options]
 * @param {Object} [options.session] - Optional Mongoose ClientSession
 * @param {Object} [options.orderModel] - Injectable model for testing
 * @param {Object} [options.couponModel] - Injectable model for testing
 * @returns {Promise<{ released: boolean, code?: string }>}
 */
export async function rollbackOrderCoupon(orderOrId, options = {}) {
  const {
    session = null,
    orderModel = Order,
    couponModel = Coupon
  } = options;

  const orderId = typeof orderOrId === 'object' && orderOrId !== null
    ? orderOrId._id || orderOrId.id
    : orderOrId;

  if (!orderId) return { released: false };

  const claimedOrder = await orderModel.findOneAndUpdate(
    {
      _id: orderId,
      'coupon.code': { $type: 'string', $ne: '' },
      couponReleased: false
    },
    {
      $set: { couponReleased: true }
    },
    { new: true, session }
  );

  if (!claimedOrder || !claimedOrder.coupon?.code) {
    return { released: false };
  }

  await couponModel.findOneAndUpdate(
    { code: claimedOrder.coupon.code, usedCount: { $gt: 0 } },
    { $inc: { usedCount: -1 } },
    { session }
  );

  if (typeof orderOrId === 'object' && orderOrId !== null) {
    orderOrId.couponReleased = true;
  }

  return { released: true, code: claimedOrder.coupon.code };
}
