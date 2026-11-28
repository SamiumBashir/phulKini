import connectToDatabase from '../../lib/db/mongodb.js';
import Order from '../../models/Order.js';
import { logAudit } from '../audit/logAudit.js';
import {
  ORDER_STATUS,
  PAYMENT_STATUS,
  canTransitionOrder,
  releaseOrderInventory,
  rollbackOrderCoupon
} from './stateMachine.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';

/**
 * Validated Order Status update using atomic conditional transition and state machine.
 *
 * Inventory & Coupon policy:
 * - Pre-delivery CANCELLED: releases reserved inventory and coupon usage at most once.
 * - Post-delivery REFUNDED: NEVER restocks inventory automatically unless
 *   `confirmItemsReturned === true` is explicitly confirmed by the return workflow.
 * - Concurrent or repeated status requests cannot double-release inventory or coupons.
 */
export async function updateOrderStatus({
  orderId,
  newStatus,
  note = '',
  actor = null,
  requestId = '',
  confirmItemsReturned = false,
  orderModel = Order,
  productModel = undefined,
  couponModel = undefined,
  connectFn = connectToDatabase,
  auditFn = logAudit
}) {
  if (!orderId || !newStatus) {
    throw new OperationalError('অর্ডার আইডি এবং নতুন স্ট্যাটাস আবশ্যক', 400);
  }

  await connectFn();

  const existing = await orderModel.findById(orderId);
  if (!existing) {
    throw new OperationalError('অর্ডারটি পাওয়া যায়নি', 404);
  }

  const oldStatus = existing.status;

  if (oldStatus === newStatus) {
    throw new OperationalError(`অর্ডারটি ইতিমধ্যেই “${newStatus}” অবস্থায় রয়েছে।`, 400);
  }

  if (!canTransitionOrder(oldStatus, newStatus)) {
    throw new OperationalError(
      `স্ট্যাটাস পরিবর্তন অবৈধ! “${oldStatus}” থেকে “${newStatus}” এ পরিবর্তন অনুমোদিত নয়।`,
      400
    );
  }

  const setFields = {
    status: newStatus
  };

  if (newStatus === ORDER_STATUS.CONFIRMED || newStatus === ORDER_STATUS.CANCELLED || newStatus === ORDER_STATUS.REFUNDED) {
    setFields.expiresAt = null;
  }

  // Mark COD orders as PAID only upon delivery completion
  if (newStatus === ORDER_STATUS.DELIVERED && existing.payment?.method === 'cod') {
    setFields['payment.status'] = PAYMENT_STATUS.PAID;
    setFields['payment.paidAt'] = new Date();
  }

  if (newStatus === ORDER_STATUS.REFUNDED) {
    setFields['payment.status'] = PAYMENT_STATUS.REFUNDED;
  }

  const updatedOrder = await orderModel.findOneAndUpdate(
    { _id: orderId, status: oldStatus },
    {
      $set: setFields,
      $push: {
        statusHistory: {
          status: newStatus,
          timestamp: new Date(),
          note: note || `স্ট্যাটাস পরিবর্তন: ${oldStatus} ➔ ${newStatus}`,
          updatedBy: actor ? `${actor.name} (${actor.role})` : 'SYSTEM'
        }
      }
    },
    { new: true }
  );

  if (!updatedOrder) {
    throw new OperationalError('অর্ডারের স্ট্যাটাস ইতিমধ্যেই পরিবর্তিত হয়েছে। অনুগ্রহ করে রিফ্রেশ করুন।', 409);
  }

  // Handle Cancellation (pre-delivery): atomically release inventory and coupon once
  if (newStatus === ORDER_STATUS.CANCELLED) {
    await releaseOrderInventory(updatedOrder, { orderModel, productModel });
    await rollbackOrderCoupon(updatedOrder, { orderModel, couponModel });
  }

  // Handle Refund (post-delivery): ONLY restock if return workflow explicitly confirmed physical return
  if (newStatus === ORDER_STATUS.REFUNDED && confirmItemsReturned === true) {
    await releaseOrderInventory(updatedOrder, { orderModel, productModel });
  }

  if (actor) {
    await auditFn({
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      action: 'UPDATE_ORDER_STATUS',
      resource: 'ORDER',
      resourceId: updatedOrder._id.toString(),
      metadata: {
        orderNumber: updatedOrder.orderNumber,
        oldStatus,
        newStatus,
        confirmItemsReturned: Boolean(confirmItemsReturned),
        note
      },
      requestId
    }).catch(() => {});
  }

  return updatedOrder;
}
