import connectToDatabase from '../../lib/db/mongodb.js';
import Order from '../../models/Order.js';
import { hasPermission } from '../../lib/security/auth.js';
import {
  verifyOrderAccessTokenHash,
  verifyOrderViewToken
} from '../../lib/security/orderAccess.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';
import mongoose from 'mongoose';

export const ORDER_ADMIN_ROLES = ['SUPER_ADMIN', 'ADMIN', 'MANAGER'];

function sanitizeOrderResponse(order) {
  if (!order) return null;
  const { accessTokenHash, idempotencyKey, ...safeOrder } = order;
  return {
    ...safeOrder,
    id: order._id ? order._id.toString() : order.id
  };
}

/**
 * Retrieve an order with strict authorization and zero existence leakage.
 *
 * Authorization rules:
 * - Admin roles (SUPER_ADMIN, ADMIN, MANAGER): can read any order (404 if missing).
 * - Other staff roles (e.g. EDITOR): 403 immediately before DB lookup.
 * - Authenticated CUSTOMER: can read only orders where customer.userId === session.id
 *   (or with valid guest accessToken / orderViewToken); returns null (404) otherwise so
 *   another customer's order existence is never leaked.
 * - Unauthenticated guest: must supply valid high-entropy order access token or
 *   signed order-view cookie; missing credentials -> 401, invalid/mismatched token -> 403
 *   uniformly regardless of whether the order exists.
 */
export async function getOrderById(orderNumberOrId, authContext = null) {
  let session = null;
  let accessToken = null;
  let orderViewToken = null;
  let orderModel = Order;
  let connectFn = connectToDatabase;

  if (authContext && typeof authContext === 'object') {
    if (
      'session' in authContext ||
      'accessToken' in authContext ||
      'orderViewToken' in authContext ||
      'orderModel' in authContext ||
      'connectFn' in authContext
    ) {
      session = authContext.session || null;
      accessToken = authContext.accessToken || null;
      orderViewToken = authContext.orderViewToken || null;
      if (authContext.orderModel) orderModel = authContext.orderModel;
      if (authContext.connectFn) connectFn = authContext.connectFn;
    } else if ('role' in authContext || 'id' in authContext) {
      // Backward compatibility for callers passing session directly
      session = authContext;
    }
  }

  const isAdmin = Boolean(session && hasPermission(session, ORDER_ADMIN_ROLES));
  const isCustomer = Boolean(session && session.role === 'CUSTOMER');

  // Authenticated staff without order-read permission (e.g. EDITOR)
  if (session && !isAdmin && !isCustomer && !accessToken && !orderViewToken) {
    throw new OperationalError('আপনার এই অর্ডার দেখার অনুমতি নেই।', 403);
  }

  // Unauthenticated request with no guest verification mechanism
  if (!session && !accessToken && !orderViewToken) {
    throw new OperationalError('অর্ডার দেখার জন্য অনুমোদন প্রয়োজন। অনুগ্রহ করে লগইন করুন।', 401);
  }

  const cleanIdentifier = typeof orderNumberOrId === 'string' ? orderNumberOrId.trim() : '';
  if (!cleanIdentifier || cleanIdentifier.length > 64) {
    if (!isAdmin && !isCustomer) {
      throw new OperationalError('অর্ডার অ্যাক্সেস টোকেন সঠিক নয়।', 403);
    }
    return null;
  }

  await connectFn();

  const isObjectId = mongoose.Types.ObjectId.isValid(cleanIdentifier);
  const normalizedOrderNumber = cleanIdentifier.toUpperCase();
  const query = isObjectId
    ? { $or: [{ _id: cleanIdentifier }, { orderNumber: normalizedOrderNumber }] }
    : { orderNumber: normalizedOrderNumber };

  const order = await orderModel.findOne(query).select('+accessTokenHash').lean();

  // Admin path: full visibility, 404 when missing
  if (isAdmin) {
    return sanitizeOrderResponse(order);
  }

  // Guest high-entropy access token verification
  if (accessToken) {
    const tokenMatches = Boolean(
      order &&
      order.accessTokenHash &&
      verifyOrderAccessTokenHash(accessToken, order.accessTokenHash)
    );
    if (tokenMatches) {
      return sanitizeOrderResponse(order);
    }
    // Uniform 403 whether order exists or not to avoid enumeration
    throw new OperationalError('অবৈধ বা মেয়াদোত্তীর্ণ অর্ডার অ্যাক্সেস টোকেন।', 403);
  }

  // Signed HttpOnly order-view cookie verification
  if (orderViewToken) {
    const verifiedView = await verifyOrderViewToken(orderViewToken);
    const cookieMatches = Boolean(
      verifiedView &&
      order &&
      verifiedView.orderId === order._id.toString() &&
      verifiedView.orderNumber === order.orderNumber
    );
    if (cookieMatches) {
      return sanitizeOrderResponse(order);
    }
    if (!isCustomer) {
      throw new OperationalError('অবৈধ বা মেয়াদোত্তীর্ণ অর্ডার অ্যাক্সেস সেশন।', 403);
    }
  }

  // Customer ownership check (strictly non-null userId match; returns null/404 uniformly)
  if (isCustomer) {
    const ownsOrder = Boolean(
      order &&
      order.customer &&
      order.customer.userId &&
      order.customer.userId.toString() === String(session.id)
    );
    if (!ownsOrder) {
      return null;
    }
    return sanitizeOrderResponse(order);
  }

  throw new OperationalError('আপনার এই অর্ডার দেখার অনুমতি নেই।', 403);
}
