export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import {
  validateSSLCommerzTransaction,
  failPendingPaymentOrder
} from '@/server/payments/sslcommerz';
import connectToDatabase from '@/lib/db/mongodb';
import Order from '@/models/Order';
import { PAYMENT_STATUS } from '@/server/orders/stateMachine';
import { ORDER_VIEW_COOKIE_NAME, signOrderViewToken } from '@/lib/security/orderAccess';
import { ENV } from '@/lib/config/env';

function getStringField(formData, key) {
  const val = formData.get(key);
  return typeof val === 'string' ? val.trim() : '';
}

export async function POST(request) {
  const appUrl = ENV.APP.URL || new URL(request.url).origin;

  try {
    const formData = await request.formData();
    const valId = getStringField(formData, 'val_id');
    const tranId = getStringField(formData, 'tran_id').toUpperCase();
    const status = getStringField(formData, 'status').toUpperCase();

    const urlOrderNum = (new URL(request.url).searchParams.get('orderNumber') || '').trim().toUpperCase();
    if (!tranId || (urlOrderNum && urlOrderNum !== tranId)) {
      return NextResponse.redirect(`${appUrl}/checkout?error=invalid_callback`, 303);
    }

    await connectToDatabase();
    const order = await Order.findOne({ orderNumber: tranId });

    if (!order) {
      return NextResponse.redirect(`${appUrl}/checkout?error=order_not_found`, 303);
    }

    // Never allow a delayed FAILED/CANCELLED callback to overwrite an already-PAID order
    if (order.payment?.status === PAYMENT_STATUS.PAID) {
      if (status === 'VALID' || status === 'VALIDATED') {
        const response = NextResponse.redirect(
          `${appUrl}/order-confirmation?orderId=${encodeURIComponent(order.orderNumber)}&status=success`,
          303
        );
        const viewToken = await signOrderViewToken({
          orderId: order._id.toString(),
          orderNumber: order.orderNumber
        });
        response.cookies.set({
          name: ORDER_VIEW_COOKIE_NAME,
          value: viewToken,
          httpOnly: true,
          secure: ENV.IS_PRODUCTION,
          sameSite: 'lax',
          path: '/',
          maxAge: 24 * 60 * 60
        });
        return response;
      }
      return NextResponse.redirect(
        `${appUrl}/order-confirmation?orderId=${encodeURIComponent(order.orderNumber)}&status=success`,
        303
      );
    }

    if (status === 'VALID' || status === 'VALIDATED') {
      const validationResult = await validateSSLCommerzTransaction({ valId, tranId });

      if (validationResult.valid && validationResult.order) {
        const verifiedOrder = validationResult.order;
        const response = NextResponse.redirect(
          `${appUrl}/order-confirmation?orderId=${encodeURIComponent(verifiedOrder.orderNumber)}&status=success`,
          303
        );

        const viewToken = await signOrderViewToken({
          orderId: verifiedOrder._id.toString(),
          orderNumber: verifiedOrder.orderNumber
        });

        response.cookies.set({
          name: ORDER_VIEW_COOKIE_NAME,
          value: viewToken,
          httpOnly: true,
          secure: ENV.IS_PRODUCTION,
          sameSite: 'lax',
          path: '/',
          maxAge: 24 * 60 * 60
        });

        return response;
      }

      if (validationResult.transientError) {
        return NextResponse.redirect(
          `${appUrl}/order-confirmation?orderId=${encodeURIComponent(tranId)}&status=pending_payment`,
          303
        );
      }

      return NextResponse.redirect(
        `${appUrl}/checkout?error=payment_verification_failed`,
        303
      );
    }

    if (status === 'FAILED') {
      await failPendingPaymentOrder({
        orderNumber: tranId,
        note: 'গেটওয়ে পেমেন্ট ব্যর্থ হয়েছে (Callback)'
      });
      return NextResponse.redirect(`${appUrl}/checkout?error=payment_failed`, 303);
    }

    if (status === 'CANCELLED' || status === 'CANCEL') {
      await failPendingPaymentOrder({
        orderNumber: tranId,
        note: 'গ্রাহক কর্তৃক পেমেন্ট বাতিল করা হয়েছে (Callback)'
      });
      return NextResponse.redirect(`${appUrl}/checkout?error=payment_cancelled`, 303);
    }

    return NextResponse.redirect(`${appUrl}/checkout?error=invalid_callback`, 303);
  } catch (error) {
    console.error('SSLCOMMERZ callback error:', error.message);
    return NextResponse.redirect(`${appUrl}/checkout?error=payment_error`, 303);
  }
}
