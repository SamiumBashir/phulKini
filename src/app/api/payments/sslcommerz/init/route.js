export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import { getServerSession } from '@/lib/security/auth';
import { getOrderById } from '@/server/orders/getOrderById';
import { initSSLCommerzPayment } from '@/server/payments/sslcommerz';
import { ORDER_VIEW_COOKIE_NAME } from '@/lib/security/orderAccess';
import { checkRateLimit, getClientIp } from '@/lib/security/rateLimit';
import { ENV } from '@/lib/config/env';
import { withApiHandler, errorResponse, successResponse } from '@/lib/errors/apiHandler';

export const POST = withApiHandler(async (request, context, requestId) => {
  const ip = getClientIp(request);
  const rateLimit = await checkRateLimit(`payment_init:${ip}`, 15, 60);
  if (!rateLimit.allowed) {
    return errorResponse('অতিরিক্ত পেমেন্ট অনুরোধ! কিছুক্ষণ পর আবার চেষ্টা করুন।', 429, requestId);
  }

  const body = await request.json();
  const orderId = typeof body?.orderId === 'string' ? body.orderId.trim() : '';
  if (!orderId) {
    return errorResponse('অর্ডার আইডি বা নম্বর আবশ্যক', 400, requestId);
  }

  const session = await getServerSession(request);
  const accessToken =
    request.headers.get('x-order-token') ||
    (typeof body?.accessToken === 'string' ? body.accessToken.trim() : null);
  const orderViewToken = request.cookies?.get?.(ORDER_VIEW_COOKIE_NAME)?.value || null;

  // Authorize caller before initializing payment for this order
  const order = await getOrderById(orderId, {
    session,
    accessToken,
    orderViewToken
  });

  if (!order) {
    return errorResponse('অর্ডারটি খুঁজে পাওয়া যায়নি', 404, requestId);
  }

  const appUrl = ENV.APP.URL || new URL(request.url).origin;
  const paymentInit = await initSSLCommerzPayment({ order, appUrl });

  if (!paymentInit.success) {
    return errorResponse(
      paymentInit.message || 'পেমেন্ট গেটওয়ে শুরু করতে সমস্যা হয়েছে।',
      400,
      requestId
    );
  }

  return successResponse({
    gatewayUrl: paymentInit.gatewayUrl,
    isSimulation: Boolean(paymentInit.isSimulation)
  });
}, 'PAYMENT_INIT');
