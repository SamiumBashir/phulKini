export const dynamic = 'force-dynamic';
import crypto from 'node:crypto';
import { releaseExpiredPendingOrders } from '@/server/orders/expirePendingOrders';
import { getServerSession, hasPermission } from '@/lib/security/auth';
import { ENV } from '@/lib/config/env';
import { withApiHandler, errorResponse, successResponse } from '@/lib/errors/apiHandler';

function verifyCronSecret(authHeader) {
  if (!ENV.CRON.SECRET || typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
    return false;
  }
  const provided = authHeader.slice(7).trim();
  if (!provided) return false;
  const a = Buffer.from(provided);
  const b = Buffer.from(ENV.CRON.SECRET);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

export const POST = withApiHandler(async (request, context, requestId) => {
  const authHeader = request.headers.get('authorization') || '';
  const hasValidCron = verifyCronSecret(authHeader);

  if (!hasValidCron) {
    const session = await getServerSession(request);
    if (!session) {
      return errorResponse('অননুমোদিত অ্যাক্সেস!', 401, requestId);
    }
    if (!hasPermission(session, ['SUPER_ADMIN', 'ADMIN'])) {
      return errorResponse('আপনার এই কাজটি করার অনুমতি নেই।', 403, requestId);
    }
  }

  const result = await releaseExpiredPendingOrders();
  return successResponse({
    ...result,
    message: 'মেয়াদোত্তীর্ণ পেন্ডিং অর্ডারগুলো প্রসেস করা হয়েছে।'
  });
}, 'ORDERS_CLEANUP_EXPIRED');
