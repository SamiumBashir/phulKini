export const dynamic = 'force-dynamic';
import { createOrder } from '@/server/orders/createOrder';
import { getOrders } from '@/server/orders/getOrders';
import { getServerSession, requireRole } from '@/lib/security/auth';
import { OrderCreateSchema } from '@/lib/validations/order';
import { checkRateLimit, getClientIp } from '@/lib/security/rateLimit';
import { initSSLCommerzPayment, failPendingPaymentOrder } from '@/server/payments/sslcommerz';
import { ORDER_VIEW_COOKIE_NAME, signOrderViewToken } from '@/lib/security/orderAccess';
import { ONLINE_PAYMENT_METHODS } from '@/server/orders/stateMachine';
import { withApiHandler, errorResponse, successResponse } from '@/lib/errors/apiHandler';
import { ENV } from '@/lib/config/env';

export const POST = withApiHandler(async (request, context, requestId) => {
  const ip = getClientIp(request);
  const userAgent = request.headers.get('user-agent') || '';
  const idempotencyKey = request.headers.get('idempotency-key') || null;

  // Rate limit: max 10 orders per minute per IP
  const rateLimit = await checkRateLimit(`order_create:${ip}`, 10, 60);
  if (!rateLimit.allowed) {
    return errorResponse(
      'অতিরিক্ত অর্ডার অনুরোধ! অনুগ্রহ করে কিছুক্ষণ পর আবার চেষ্টা করুন।',
      429,
      requestId
    );
  }

  const body = await request.json();
  const validation = OrderCreateSchema.safeParse(body);

  if (!validation.success) {
    return errorResponse(
      validation.error.errors[0]?.message || 'ভুল অর্ডার তথ্য প্রদান করা হয়েছে',
      400,
      requestId,
      validation.error.errors
    );
  }

  const session = await getServerSession(request);
  const userId = session?.id || null;

  const { order, accessToken, isDuplicate } = await createOrder({
    items: validation.data.items,
    delivery: validation.data.delivery,
    couponCode: validation.data.couponCode,
    paymentMethod: validation.data.paymentMethod,
    userId,
    idempotencyKey,
    ip,
    userAgent,
    requestId
  });

  let paymentRedirectUrl = null;
  const isOnlinePayment = ONLINE_PAYMENT_METHODS.includes(validation.data.paymentMethod);

  if (isOnlinePayment) {
    const appUrl = ENV.APP.URL || new URL(request.url).origin;
    const paymentInit = await initSSLCommerzPayment({ order, appUrl });
    if (paymentInit.success) {
      paymentRedirectUrl = paymentInit.gatewayUrl;
    } else {
      // Critical: immediately release reserved inventory & coupon if payment init fails
      if (!isDuplicate) {
        await failPendingPaymentOrder({
          orderNumber: order.orderNumber,
          note: 'অনলাইন পেমেন্ট গেটওয়ে সেশন শুরু করতে ব্যর্থ হওয়ায় অর্ডার বাতিল'
        });
      }
      return errorResponse(
        paymentInit.message || 'পেমেন্ট গেটওয়ে শুরু করতে সমস্যা হয়েছে। অনুগ্রহ করে ক্যাশ অন ডেলিভারি বেছে নিন।',
        502,
        requestId
      );
    }
  }

  const response = successResponse(
    {
      order: {
        id: order._id.toString(),
        orderNumber: order.orderNumber,
        total: order.pricing.total,
        paymentMethod: order.payment.method,
        paymentStatus: order.payment.status,
        status: order.status
      },
      orderAccessToken: accessToken,
      paymentRedirectUrl,
      message: isOnlinePayment
        ? 'অর্ডার তৈরি হয়েছে — নিরাপদ পেমেন্ট গেটওয়েতে পাঠানো হচ্ছে...'
        : 'আপনার অর্ডার সফলভাবে সিস্টেমে গৃহীত হয়েছে! 🌸'
    },
    isDuplicate ? 200 : 201
  );

  // Set signed HttpOnly order-view cookie so legitimate browser redirects can read confirmation safely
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
}, 'ORDERS_CREATE');

export const GET = withApiHandler(async (request) => {
  await requireRole(request, ['SUPER_ADMIN', 'ADMIN', 'MANAGER']);

  const { searchParams } = new URL(request.url);
  const status = searchParams.get('status');
  const search = searchParams.get('search');
  const parsedLimit = parseInt(searchParams.get('limit') || '50', 10);
  const parsedSkip = parseInt(searchParams.get('skip') || '0', 10);
  const limit = Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(100, parsedLimit) : 50;
  const skip = Number.isFinite(parsedSkip) && parsedSkip >= 0 ? parsedSkip : 0;

  const result = await getOrders({ status, search, limit, skip });

  return successResponse({
    ...result
  });
}, 'ORDERS_LIST');
