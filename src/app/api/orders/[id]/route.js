export const dynamic = 'force-dynamic';
import { getOrderById } from '@/server/orders/getOrderById';
import { getServerSession } from '@/lib/security/auth';
import { ORDER_VIEW_COOKIE_NAME } from '@/lib/security/orderAccess';
import { checkRateLimit, getClientIp } from '@/lib/security/rateLimit';
import { withApiHandler, errorResponse, successResponse } from '@/lib/errors/apiHandler';

export const GET = withApiHandler(async (request, { params }, requestId) => {
  const ip = getClientIp(request);
  const rateLimit = await checkRateLimit(`order_detail:${ip}`, 30, 60);
  if (!rateLimit.allowed) {
    return errorResponse(
      'অতিরিক্ত অনুরোধ পাঠানো হয়েছে। অনুগ্রহ করে কিছুক্ষণ পর আবার চেষ্টা করুন।',
      429,
      requestId
    );
  }

  const { id } = await params;
  const session = await getServerSession(request);

  const url = new URL(request.url);
  const accessToken =
    request.headers.get('x-order-token') ||
    url.searchParams.get('token') ||
    null;

  const orderViewToken = request.cookies?.get?.(ORDER_VIEW_COOKIE_NAME)?.value || null;

  const order = await getOrderById(id, {
    session,
    accessToken,
    orderViewToken
  });

  if (!order) {
    return errorResponse('অর্ডারটি খুঁজে পাওয়া যায়নি', 404, requestId);
  }

  return successResponse({ order });
}, 'ORDER_DETAIL');
