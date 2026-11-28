export const dynamic = 'force-dynamic';
import { requireRole } from '@/lib/security/auth';
import { getAdminAnalytics } from '@/server/admin/getAnalytics';
import { withApiHandler, successResponse } from '@/lib/errors/apiHandler';

export const GET = withApiHandler(async (request) => {
  await requireRole(request, ['SUPER_ADMIN', 'ADMIN', 'MANAGER']);

  const analytics = await getAdminAnalytics();
  return successResponse(analytics);
}, 'ADMIN_ANALYTICS');
