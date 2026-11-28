import crypto from 'node:crypto';
import connectToDatabase from '../../lib/db/mongodb.js';
import Order from '../../models/Order.js';
import Product from '../../models/Product.js';
import Coupon from '../../models/Coupon.js';
import cache from '../../lib/redis/redis.js';
import { calculateOrder } from './calculateOrder.js';
import { ORDER_STATUS, PAYMENT_STATUS, ONLINE_PAYMENT_METHODS } from './stateMachine.js';
import { logAudit } from '../audit/logAudit.js';
import { generateOrderAccessToken, normalizePhone } from '../../lib/security/orderAccess.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';
import mongoose from 'mongoose';

const PENDING_PAYMENT_TTL_MS = 30 * 60 * 1000; // 30 minutes
const MAX_ORDER_NUMBER_RETRIES = 5;

function generateSecureOrderNumber() {
  return `PK-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
}

function isStandaloneTransactionUnsupported(err) {
  if (!err) return false;
  return (
    err.code === 20 ||
    /Transaction numbers are only allowed|replica set|does not support transactions/i.test(err.message || '')
  );
}

/**
 * Aggregate stock quantities per distinct catalog product ID so duplicate lines
 * in the same cart cannot bypass stock checks or cause partial failures.
 */
export function aggregateProductQuantities(verifiedItems) {
  const map = new Map();
  for (const item of verifiedItems || []) {
    if (item.productId && mongoose.Types.ObjectId.isValid(item.productId)) {
      const pid = item.productId.toString();
      const prev = map.get(pid);
      map.set(pid, {
        productId: item.productId,
        quantity: (prev?.quantity || 0) + item.quantity,
        nameSnapshot: item.nameSnapshot
      });
    }
  }
  return Array.from(map.values());
}

/**
 * Execute order creation core steps (optionally inside a MongoDB session/transaction).
 * When `session` is null (compensating-action fallback mode for standalone MongoDB),
 * explicitly rolls back all reserved stock and claimed coupon usage on any failure.
 */
async function executeOrderCreation({
  items,
  delivery,
  couponCode,
  paymentMethod,
  userId,
  scopedIdempotencyKey,
  session = null,
  orderModel = Order,
  productModel = Product,
  couponModel = Coupon,
  connectFn = connectToDatabase
}) {
  const { verifiedItems, pricing, coupon } = await calculateOrder({
    items,
    couponCode,
    deliveryZone: delivery.zone || 'dhaka_inside',
    session,
    productModel,
    couponModel,
    connectFn
  });

  const productsToReserve = aggregateProductQuantities(verifiedItems);
  const reservedProducts = [];
  let claimedCouponCode = null;

  try {
    // 1. Atomically reserve inventory for all database products
    for (const entry of productsToReserve) {
      const reserved = await productModel.findOneAndUpdate(
        {
          _id: entry.productId,
          stock: { $gte: entry.quantity },
          isAvailable: true
        },
        { $inc: { stock: -entry.quantity } },
        { new: true, session }
      );

      if (!reserved) {
        throw new OperationalError(
          `দুঃখিত, “${entry.nameSnapshot}” এর স্টক এইমাত্র শেষ হয়ে গেছে। অনুগ্রহ করে কার্ট আপডেট করুন।`,
          400
        );
      }

      if (reserved.stock <= 0 && reserved.inStock) {
        await productModel.updateOne(
          { _id: reserved._id, stock: { $lte: 0 } },
          { $set: { inStock: false } },
          { session }
        );
      }

      reservedProducts.push({ productId: entry.productId, quantity: entry.quantity });
    }

    // 2. Atomically claim coupon usage (NEVER create discounted order if claim fails)
    let appliedCouponCode = null;
    let appliedCouponDiscount = 0;

    if (coupon && coupon.code) {
      const now = new Date();
      const updatedCoupon = await couponModel.findOneAndUpdate(
        {
          code: coupon.code,
          isActive: true,
          startDate: { $lte: now },
          endDate: { $gte: now },
          $or: [{ usageLimit: null }, { $expr: { $lt: ['$usedCount', '$usageLimit'] } }]
        },
        { $inc: { usedCount: 1 } },
        { new: true, session }
      );

      if (!updatedCoupon) {
        throw new OperationalError(
          'দুঃখিত, এই কুপনটির ব্যবহারের সর্বোচ্চ সীমা এইমাত্র পূর্ণ হয়েছে। অনুগ্রহ করে কুপন ছাড়াই আবার চেষ্টা করুন।',
          409
        );
      }

      claimedCouponCode = updatedCoupon.code;
      appliedCouponCode = updatedCoupon.code;
      appliedCouponDiscount = coupon.discount;
    }

    // 3. Create Order document with collision-safe order number & high-entropy access token
    const isOnlinePayment = ONLINE_PAYMENT_METHODS.includes(paymentMethod);
    const initialOrderStatus = isOnlinePayment ? ORDER_STATUS.PENDING_PAYMENT : ORDER_STATUS.CONFIRMED;
    const initialPaymentStatus = isOnlinePayment ? PAYMENT_STATUS.PENDING : PAYMENT_STATUS.UNPAID;
    const { rawToken, tokenHash } = generateOrderAccessToken();
    const expiresAt = isOnlinePayment ? new Date(Date.now() + PENDING_PAYMENT_TTL_MS) : null;

    let createdOrder = null;
    for (let attempt = 0; attempt < MAX_ORDER_NUMBER_RETRIES; attempt += 1) {
      const orderNumber = generateSecureOrderNumber();
      const docPayload = {
        orderNumber,
        customer: {
          userId: userId || null,
          name: delivery.name.trim(),
          phone: delivery.phone.trim(),
          altPhone: delivery.altPhone ? delivery.altPhone.trim() : '',
          email: delivery.email ? delivery.email.trim().toLowerCase() : ''
        },
        items: verifiedItems,
        delivery: {
          name: delivery.name.trim(),
          phone: delivery.phone.trim(),
          altPhone: delivery.altPhone ? delivery.altPhone.trim() : '',
          address: delivery.address.trim(),
          area: delivery.area || 'বনানী',
          city: delivery.city || 'ঢাকা',
          zone: delivery.zone || 'dhaka_inside',
          date: delivery.date,
          timeSlot: delivery.timeSlot || 'morning',
          giftMessage: delivery.giftMessage ? delivery.giftMessage.trim() : '',
          instructions: delivery.instructions ? delivery.instructions.trim() : ''
        },
        pricing,
        coupon: {
          code: appliedCouponCode,
          discount: appliedCouponDiscount
        },
        payment: {
          method: paymentMethod,
          status: initialPaymentStatus,
          transactionId: null,
          valId: null,
          paidAt: null
        },
        status: initialOrderStatus,
        inventoryReserved: reservedProducts.length > 0,
        inventoryReleased: false,
        couponReleased: false,
        expiresAt,
        accessTokenHash: tokenHash,
        idempotencyKey: scopedIdempotencyKey || null,
        statusHistory: [
          {
            status: initialOrderStatus,
            timestamp: new Date(),
            note: isOnlinePayment
              ? 'অর্ডার প্রস্তুত — অনলাইন পেমেন্টের অপেক্ষায়'
              : 'ক্যাশ অন ডেলিভারিতে অর্ডার নিশ্চিত হয়েছে',
            updatedBy: 'SYSTEM'
          }
        ]
      };

      try {
        if (session) {
          const docs = await orderModel.create([docPayload], { session });
          createdOrder = docs[0];
        } else {
          createdOrder = await orderModel.create(docPayload);
        }
        break;
      } catch (createErr) {
        if (createErr?.code === 11000 && createErr?.keyPattern?.orderNumber && attempt < MAX_ORDER_NUMBER_RETRIES - 1) {
          continue;
        }
        throw createErr;
      }
    }

    if (!createdOrder) {
      throw new OperationalError('অর্ডার নম্বর তৈরিতে সমস্যা হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।', 500);
    }

    return { order: createdOrder, accessToken: rawToken, reservedCount: reservedProducts.length };
  } catch (err) {
    // Explicit compensating rollback when not inside an active MongoDB transaction
    if (!session) {
      for (const res of reservedProducts) {
        await productModel.findByIdAndUpdate(res.productId, {
          $inc: { stock: res.quantity }
        }).catch(() => {});
        await productModel.updateOne(
          { _id: res.productId, isAvailable: true, stock: { $gt: 0 } },
          { $set: { inStock: true } }
        ).catch(() => {});
      }

      if (claimedCouponCode) {
        await couponModel.findOneAndUpdate(
          { code: claimedCouponCode, usedCount: { $gt: 0 } },
          { $inc: { usedCount: -1 } }
        ).catch(() => {});
      }
    }
    throw err;
  }
}

/**
 * Atomically create an order with guaranteed stock reservation, atomic coupon claim,
 * idempotency protection, and MongoDB ACID transaction (with explicit compensating fallback
 * on standalone MongoDB topologies that do not support replica-set transactions).
 */
export async function createOrder({
  items,
  delivery,
  couponCode = null,
  paymentMethod = 'cod',
  userId = null,
  idempotencyKey = null,
  ip = '',
  userAgent = '',
  requestId = '',
  deps = {}
}) {
  const {
    connectFn = connectToDatabase,
    orderModel = Order,
    productModel = Product,
    couponModel = Coupon,
    startSessionFn = () => mongoose.startSession(),
    auditFn = logAudit,
    invalidateCacheFn = () => cache.delByPrefix('products:')
  } = deps;

  await connectFn();

  const cleanIdempotency =
    typeof idempotencyKey === 'string' && idempotencyKey.trim()
      ? idempotencyKey.trim().slice(0, 128)
      : null;

  const callerScope = userId ? String(userId) : normalizePhone(delivery?.phone || '') || 'guest';
  const scopedIdempotencyKey = cleanIdempotency ? `${callerScope}:${cleanIdempotency}` : null;

  // 1. Idempotency protection against duplicate checkout submissions
  if (scopedIdempotencyKey) {
    const existingOrder = await orderModel.findOne({ idempotencyKey: scopedIdempotencyKey });
    if (existingOrder) {
      return { order: existingOrder, accessToken: null, isDuplicate: true };
    }
  }

  let creationResult = null;
  const mongoSession = await startSessionFn();

  try {
    try {
      await mongoSession.withTransaction(async () => {
        creationResult = await executeOrderCreation({
          items,
          delivery,
          couponCode,
          paymentMethod,
          userId,
          scopedIdempotencyKey,
          session: mongoSession,
          orderModel,
          productModel,
          couponModel,
          connectFn
        });
      });
    } catch (txErr) {
      if (isStandaloneTransactionUnsupported(txErr)) {
        // Explicit compensating-action fallback for standalone MongoDB without replica set
        console.warn('⚠️ [ORDER] MongoDB topology does not support transactions; running compensating-action mode.');
        creationResult = await executeOrderCreation({
          items,
          delivery,
          couponCode,
          paymentMethod,
          userId,
          scopedIdempotencyKey,
          session: null,
          orderModel,
          productModel,
          couponModel,
          connectFn
        });
      } else {
        throw txErr;
      }
    }
  } catch (err) {
    // Handle concurrent identical request hitting unique idempotencyKey index (E11000)
    if (err?.code === 11000 && err?.keyPattern?.idempotencyKey && scopedIdempotencyKey) {
      const existingOrder = await orderModel.findOne({ idempotencyKey: scopedIdempotencyKey });
      if (existingOrder) {
        return { order: existingOrder, accessToken: null, isDuplicate: true };
      }
    }
    throw err;
  } finally {
    await mongoSession.endSession();
  }

  const { order, accessToken, reservedCount } = creationResult;

  if (reservedCount > 0) {
    await invalidateCacheFn().catch(() => {});
  }

  await auditFn({
    actorId: userId,
    actorName: delivery.name,
    actorRole: 'CUSTOMER',
    action: 'CREATE_ORDER',
    resource: 'ORDER',
    resourceId: order._id.toString(),
    metadata: {
      orderNumber: order.orderNumber,
      total: order.pricing.total,
      method: paymentMethod,
      status: order.status
    },
    ip,
    userAgent,
    requestId
  });

  return { order, accessToken, isDuplicate: false };
}
