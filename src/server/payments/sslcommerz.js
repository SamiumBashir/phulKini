import connectToDatabase from '../../lib/db/mongodb.js';
import Order from '../../models/Order.js';
import { logAudit } from '../audit/logAudit.js';
import { ENV } from '../../lib/config/env.js';
import {
  ORDER_STATUS,
  PAYMENT_STATUS,
  ONLINE_PAYMENT_METHODS,
  releaseOrderInventory,
  rollbackOrderCoupon
} from '../orders/stateMachine.js';

const STORE_ID = ENV.PAYMENTS.SSLCOMMERZ_STORE_ID;
const STORE_PASSWORD = ENV.PAYMENTS.SSLCOMMERZ_STORE_PASSWORD;
const IS_LIVE = ENV.PAYMENTS.SSLCOMMERZ_IS_LIVE;

const BASE_URL = IS_LIVE
  ? 'https://securepay.sslcommerz.com'
  : 'https://sandbox.sslcommerz.com';

/**
 * Parse a monetary BDT amount into exact integer paisa (1 BDT = 100 paisa)
 * without Math.round() or floating-point precision errors.
 * Returns null if missing, malformed, negative, or more than 2 decimal places.
 *
 * @param {string|number} rawAmount
 * @returns {number|null}
 */
export function parseExactPaisa(rawAmount) {
  if (rawAmount === null || rawAmount === undefined) return null;

  let normalized;
  if (typeof rawAmount === 'number') {
    if (!Number.isFinite(rawAmount) || rawAmount < 0) return null;
    normalized = rawAmount.toString();
  } else if (typeof rawAmount === 'string') {
    normalized = rawAmount.trim();
  } else {
    return null;
  }

  const match = normalized.match(/^(\d+)(?:\.(\d{1,2}))?$/);
  if (!match) return null;

  const whole = Number(match[1]);
  const frac = Number((match[2] || '').padEnd(2, '0'));
  if (!Number.isSafeInteger(whole) || !Number.isSafeInteger(frac)) return null;

  const totalPaisa = whole * 100 + frac;
  if (!Number.isSafeInteger(totalPaisa) || totalPaisa <= 0) return null;

  return totalPaisa;
}

/**
 * Initialize SSLCOMMERZ Payment Session
 */
export async function initSSLCommerzPayment({ order, appUrl }) {
  if (!order || !order.pricing || !order.pricing.total || !order.orderNumber) {
    return { success: false, message: 'অবৈধ অর্ডার তথ্য' };
  }

  if (!ONLINE_PAYMENT_METHODS.includes(order.payment?.method)) {
    return { success: false, message: 'এই অর্ডারের জন্য অনলাইন পেমেন্ট প্রযোজ্য নয়।' };
  }

  if (order.payment?.status === PAYMENT_STATUS.PAID) {
    return { success: false, message: 'এই অর্ডারের পেমেন্ট ইতিমধ্যেই সম্পন্ন হয়েছে।' };
  }

  if (order.status !== ORDER_STATUS.PENDING_PAYMENT) {
    return { success: false, message: 'অর্ডারটি পেমেন্টের জন্য উপযুক্ত অবস্থায় নেই।' };
  }

  const isProdRuntime =
    ENV.IS_PRODUCTION ||
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL_ENV === 'production';

  // Strict safeguard: development payment simulation is strictly forbidden in production
  if (!isProdRuntime && ENV.PAYMENTS.PAYMENT_SIMULATION) {
    console.warn(`[DEV] Payment simulation mode active (order remains PENDING_PAYMENT): ${order.orderNumber}`);
    return {
      success: true,
      gatewayUrl: `${appUrl}/order-confirmation?orderId=${order.orderNumber}&status=pending_payment`,
      isSimulation: true
    };
  }

  if (!STORE_ID || !STORE_PASSWORD) {
    console.error('SSLCOMMERZ credentials missing in environment');
    return {
      success: false,
      message: 'পেমেন্ট গেটওয়ে কনফিগারেশন অনুপস্থিত। অনুগ্রহ করে ক্যাশ অন ডেলিভারি নির্বাচন করুন।'
    };
  }

  if (!appUrl) {
    return {
      success: false,
      message: 'অ্যাপ্লিকেশন ইউআরএল কনফিগার করা নেই।'
    };
  }

  const initUrl = `${BASE_URL}/gwprocess/v4/api.php`;

  const deliveryName = order.delivery?.name || order.customer?.name || 'Phul Kini Customer';
  const deliveryPhone = order.delivery?.phone || order.customer?.phone || '01700000000';
  const deliveryAddress = order.delivery?.address || 'Dhaka, Bangladesh';
  const deliveryCity = order.delivery?.city || 'Dhaka';
  const deliveryArea = order.delivery?.area || deliveryCity;
  const customerEmail = order.customer?.email || 'customer@phulkini.com';
  const itemCount = (order.items && order.items.length > 0) ? order.items.length.toString() : '1';
  const productName = order.items?.[0]?.nameSnapshot || order.items?.[0]?.name || 'Phul Kini Floral Arrangement';

  const payload = new URLSearchParams({
    store_id: STORE_ID,
    store_passwd: STORE_PASSWORD,
    total_amount: Number(order.pricing.total).toFixed(2),
    currency: 'BDT',
    tran_id: order.orderNumber,
    success_url: `${appUrl}/api/payments/sslcommerz/callback?status=success&orderNumber=${encodeURIComponent(order.orderNumber)}`,
    fail_url: `${appUrl}/api/payments/sslcommerz/callback?status=fail&orderNumber=${encodeURIComponent(order.orderNumber)}`,
    cancel_url: `${appUrl}/api/payments/sslcommerz/callback?status=cancel&orderNumber=${encodeURIComponent(order.orderNumber)}`,
    ipn_url: `${appUrl}/api/payments/sslcommerz/ipn`,

    cus_name: deliveryName,
    cus_email: customerEmail,
    cus_add1: deliveryAddress,
    cus_add2: deliveryArea,
    cus_city: deliveryCity,
    cus_state: deliveryArea,
    cus_postcode: '1200',
    cus_country: 'Bangladesh',
    cus_phone: deliveryPhone,
    cus_fax: deliveryPhone,

    shipping_method: 'Courier',
    num_of_item: itemCount,
    ship_name: deliveryName,
    ship_add1: deliveryAddress,
    ship_add2: deliveryArea,
    ship_city: deliveryCity,
    ship_state: deliveryArea,
    ship_postcode: '1200',
    ship_country: 'Bangladesh',

    product_name: productName,
    product_category: 'Boutique Florist',
    product_profile: 'general'
  });

  try {
    const response = await fetch(initUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: payload.toString(),
      signal: AbortSignal.timeout(15000)
    });

    if (!response.ok) {
      return {
        success: false,
        message: 'পেমেন্ট গেটওয়ে থেকে সঠিক সাড়া পাওয়া যায়নি।'
      };
    }

    const data = await response.json();

    if (data?.status === 'SUCCESS' && data?.GatewayPageURL) {
      return {
        success: true,
        gatewayUrl: data.GatewayPageURL,
        sessionKey: data.sessionkey
      };
    }

    console.error('SSLCOMMERZ initialization failed:', data?.failedreason || data?.status || 'UNKNOWN');
    return {
      success: false,
      message: data?.failedreason || 'পেমেন্ট গেটওয়ে শুরু করতে সমস্যা হয়েছে।'
    };
  } catch (error) {
    console.error('SSLCOMMERZ connection error:', error.message);
    return {
      success: false,
      message: 'পেমেন্ট গেটওয়ে সার্ভারের সাথে সংযোগ স্থাপন করা যায়নি।'
    };
  }
}

/**
 * Atomically cancel a PENDING_PAYMENT order on definitive gateway failure/cancellation/validation mismatch.
 * Strictly guards against overwriting already-PAID or non-PENDING_PAYMENT orders.
 */
export async function failPendingPaymentOrder({
  orderNumber,
  note = 'পেমেন্ট ব্যর্থ বা বাতিল হওয়ায় অর্ডার বাতিল করা হয়েছে',
  updatedBy = 'SSLCOMMERZ_GATEWAY',
  orderModel = Order,
  productModel = undefined,
  couponModel = undefined
}) {
  if (!orderNumber || typeof orderNumber !== 'string') {
    return { updated: false, alreadyPaid: false };
  }

  const cleanOrderNum = orderNumber.trim().toUpperCase();

  const updatedOrder = await orderModel.findOneAndUpdate(
    {
      orderNumber: cleanOrderNum,
      status: ORDER_STATUS.PENDING_PAYMENT,
      'payment.method': { $in: ONLINE_PAYMENT_METHODS },
      'payment.status': PAYMENT_STATUS.PENDING
    },
    {
      $set: {
        status: ORDER_STATUS.CANCELLED,
        'payment.status': PAYMENT_STATUS.FAILED,
        expiresAt: null
      },
      $push: {
        statusHistory: {
          status: ORDER_STATUS.CANCELLED,
          timestamp: new Date(),
          note,
          updatedBy
        }
      }
    },
    { new: true }
  );

  if (!updatedOrder) {
    const existing = await orderModel.findOne({ orderNumber: cleanOrderNum });
    const alreadyPaid = Boolean(existing && existing.payment?.status === PAYMENT_STATUS.PAID);
    return { updated: false, alreadyPaid, order: existing || null };
  }

  await releaseOrderInventory(updatedOrder, { orderModel, productModel });
  await rollbackOrderCoupon(updatedOrder, { orderModel, couponModel });

  return { updated: true, alreadyPaid: false, order: updatedOrder };
}

/**
 * Server-Side Cryptographic Validation of SSLCOMMERZ Transaction.
 * - Verifies exact tran_id == order.orderNumber
 * - Verifies val_id against official SSLCOMMERZ validation API
 * - Requires exact currency === 'BDT'
 * - Compares amount in exact integer paisa (no Math.round or float comparisons)
 * - Uses atomic conditional update to eliminate callback/IPN race conditions
 * - Never overwrites an already-PAID order
 */
export async function validateSSLCommerzTransaction({
  valId,
  tranId,
  fetchImpl = fetch,
  orderModel = Order,
  productModel = undefined,
  couponModel = undefined,
  connectFn = connectToDatabase,
  auditFn = logAudit,
  storeId = STORE_ID,
  storePassword = STORE_PASSWORD
}) {
  if (
    !valId ||
    typeof valId !== 'string' ||
    !tranId ||
    typeof tranId !== 'string'
  ) {
    return { valid: false, statusCode: 400, message: 'যাচাইকরণ প্যারামিটার অনুপস্থিত' };
  }

  const cleanValId = valId.trim();
  const cleanTranId = tranId.trim().toUpperCase();

  if (
    !cleanValId ||
    cleanValId.length > 128 ||
    /[\s\r\n]/.test(cleanValId) ||
    !/^PK-[A-Z0-9]{4,20}$/.test(cleanTranId)
  ) {
    return { valid: false, statusCode: 400, message: 'অবৈধ পেমেন্ট ভেরিফিকেশন প্যারামিটার' };
  }

  try {
    await connectFn();
    const order = await orderModel.findOne({ orderNumber: cleanTranId });

    if (!order) {
      return { valid: false, statusCode: 404, message: 'অর্ডারটি খুঁজে পাওয়া যায়নি' };
    }

    // Idempotency: if already PAID, never re-process or overwrite
    if (order.payment?.status === PAYMENT_STATUS.PAID) {
      if (order.payment?.valId && order.payment.valId !== cleanValId) {
        return {
          valid: false,
          alreadyPaid: true,
          statusCode: 409,
          message: 'অর্ডারটি ইতিমধ্যেই অন্য ট্রানজেকশন দিয়ে পরিশোধিত হয়েছে'
        };
      }
      return { valid: true, order, alreadyPaid: true };
    }

    // Validate expected payment gateway & payable state
    if (!ONLINE_PAYMENT_METHODS.includes(order.payment?.method)) {
      return {
        valid: false,
        statusCode: 400,
        message: 'এই অর্ডারের পেমেন্ট মেথড অনলাইন গেটওয়ে নয়।'
      };
    }

    if (order.status !== ORDER_STATUS.PENDING_PAYMENT || order.payment?.status !== PAYMENT_STATUS.PENDING) {
      return {
        valid: false,
        statusCode: 409,
        message: 'অর্ডারটি পেমেন্ট গ্রহণের অবস্থায় নেই।'
      };
    }

    // Ensure val_id is not being replayed from another order
    const replayOrder = await orderModel.findOne({
      'payment.valId': cleanValId,
      orderNumber: { $ne: cleanTranId }
    });
    if (replayOrder) {
      return {
        valid: false,
        statusCode: 409,
        message: 'এই পেমেন্ট ভেরিফিকেশন আইডি ইতিমধ্যেই ব্যবহৃত হয়েছে।'
      };
    }

    if (!storeId || !storePassword) {
      return { valid: false, statusCode: 500, message: 'পেমেন্ট ভেরিফিকেশন ক্রেডেনশিয়াল অনুপস্থিত' };
    }

    const validationUrl = `${BASE_URL}/validator/api/validationserverAPI.php?val_id=${encodeURIComponent(
      cleanValId
    )}&store_id=${encodeURIComponent(storeId)}&store_passwd=${encodeURIComponent(storePassword)}&format=json`;

    const response = await fetchImpl(validationUrl, {
      method: 'GET',
      signal: AbortSignal.timeout(12000)
    });

    if (!response || !response.ok) {
      return {
        valid: false,
        transientError: true,
        statusCode: 502,
        message: 'পেমেন্ট গেটওয়ে ভেরিফিকেশন সার্ভার থেকে সঠিক সাড়া পাওয়া যায়নি।'
      };
    }

    const data = await response.json();
    if (!data || typeof data !== 'object') {
      return {
        valid: false,
        transientError: true,
        statusCode: 502,
        message: 'পেমেন্ট গেটওয়ে থেকে অসম্পূর্ণ তথ্য পাওয়া গেছে।'
      };
    }

    const gatewayStatus = String(data.status || '').trim().toUpperCase();
    if (gatewayStatus !== 'VALID' && gatewayStatus !== 'VALIDATED') {
      await failPendingPaymentOrder({
        orderNumber: cleanTranId,
        note: `গেটওয়ে ভেরিফিকেশন ব্যর্থ (${gatewayStatus || 'INVALID'})`,
        orderModel,
        productModel,
        couponModel
      });
      return {
        valid: false,
        statusCode: 400,
        message: data.error || 'পেমেন্ট গেটওয়ে ভেরিফিকেশন ব্যর্থ হয়েছে'
      };
    }

    // Security Check 1: Verify exact transaction ID matches expected order number
    const returnedTranId = String(data.tran_id || '').trim().toUpperCase();
    if (!returnedTranId || returnedTranId !== order.orderNumber) {
      console.error(`[SECURITY ALERT] SSLCOMMERZ tran_id mismatch for ${cleanTranId}`);
      await failPendingPaymentOrder({
        orderNumber: cleanTranId,
        note: 'পেমেন্ট ট্রানজেকশন আইডি অর্ডারের সাথে মেলেনি',
        orderModel,
        productModel,
        couponModel
      });
      return { valid: false, statusCode: 400, message: 'পেমেন্ট ট্রানজেকশন আইডি অর্ডারের সাথে মেলেনি।' };
    }

    // Security Check 2: Verify returned val_id if provided matches requested val_id
    if (data.val_id && String(data.val_id).trim() !== cleanValId) {
      await failPendingPaymentOrder({
        orderNumber: cleanTranId,
        note: 'পেমেন্ট ভ্যালিডেশন আইডি মেলেনি',
        orderModel,
        productModel,
        couponModel
      });
      return { valid: false, statusCode: 400, message: 'পেমেন্ট ভ্যালিডেশন আইডি সঠিক নয়।' };
    }

    // Security Check 3: Require exact BDT currency match
    const currency = String(data.currency || '').trim().toUpperCase();
    const currencyType = data.currency_type ? String(data.currency_type).trim().toUpperCase() : 'BDT';
    if (currency !== 'BDT' || currencyType !== 'BDT') {
      await failPendingPaymentOrder({
        orderNumber: cleanTranId,
        note: `অবৈধ মুদ্রা (${currency || 'MISSING'})`,
        orderModel,
        productModel,
        couponModel
      });
      return { valid: false, statusCode: 400, message: 'মুদ্রা (Currency) অবশ্যই BDT হতে হবে।' };
    }

    // Security Check 4: Exact paisa amount verification (no Math.round or float comparisons)
    const paidPaisa = parseExactPaisa(data.amount);
    const expectedPaisa = parseExactPaisa(order.pricing?.total);

    if (paidPaisa === null || expectedPaisa === null || paidPaisa !== expectedPaisa) {
      console.error(`[SECURITY ALERT] Payment amount mismatch for ${cleanTranId}: paidPaisa=${paidPaisa}, expectedPaisa=${expectedPaisa}`);
      await failPendingPaymentOrder({
        orderNumber: cleanTranId,
        note: 'পরিশোধিত অর্থের পরিমাণ অর্ডারের মোট মূল্যের সাথে মেলেনি',
        orderModel,
        productModel,
        couponModel
      });
      return { valid: false, statusCode: 400, message: 'পরিশোধিত অর্থের পরিমাণ অর্ডারের সাথে মেলেনি।' };
    }

    // Atomic conditional transition prevents callback/IPN race conditions
    const paidAt = new Date();
    const cardType = String(data.card_type || data.card_brand || '').trim();
    const bankTranId = String(data.bank_tran_id || '').trim();

    const updatedOrder = await orderModel.findOneAndUpdate(
      {
        _id: order._id,
        status: ORDER_STATUS.PENDING_PAYMENT,
        'payment.method': { $in: ONLINE_PAYMENT_METHODS },
        'payment.status': PAYMENT_STATUS.PENDING
      },
      {
        $set: {
          'payment.status': PAYMENT_STATUS.PAID,
          'payment.transactionId': cleanTranId,
          'payment.valId': cleanValId,
          'payment.bankTranId': bankTranId,
          'payment.cardType': cardType,
          'payment.paidAt': paidAt,
          status: ORDER_STATUS.CONFIRMED,
          expiresAt: null
        },
        $push: {
          statusHistory: {
            status: ORDER_STATUS.CONFIRMED,
            timestamp: paidAt,
            note: `অনলাইন পেমেন্ট সম্পন্ন (${cardType || 'SSLCOMMERZ'} - ৳${order.pricing.total})`,
            updatedBy: 'SSLCOMMERZ_GATEWAY'
          }
        }
      },
      { new: true }
    );

    if (!updatedOrder) {
      // Another concurrent worker (callback or IPN) won the transition
      const latestOrder = await orderModel.findOne({ orderNumber: cleanTranId });
      if (latestOrder && latestOrder.payment?.status === PAYMENT_STATUS.PAID) {
        if (latestOrder.payment?.valId && latestOrder.payment.valId !== cleanValId) {
          return {
            valid: false,
            alreadyPaid: true,
            statusCode: 409,
            message: 'অর্ডারটি ইতিমধ্যেই অন্য ট্রানজেকশনে পরিশোধিত হয়েছে'
          };
        }
        return { valid: true, order: latestOrder, alreadyPaid: true };
      }

      return {
        valid: false,
        statusCode: 409,
        message: 'অর্ডারের পেমেন্ট স্টেট আপডেট করা যায়নি।'
      };
    }

    await auditFn({
      action: 'PAYMENT_VERIFIED',
      resource: 'PAYMENT',
      resourceId: updatedOrder._id.toString(),
      metadata: {
        orderNumber: cleanTranId,
        valId: cleanValId,
        amount: order.pricing.total,
        cardType: cardType
      }
    }).catch(() => {});

    return { valid: true, order: updatedOrder, data };
  } catch (error) {
    console.error('SSLCOMMERZ validation error:', error.message);
    return {
      valid: false,
      transientError: true,
      statusCode: 500,
      message: 'পেমেন্ট যাচাইকরণে ত্রুটি ঘটেছে'
    };
  }
}
