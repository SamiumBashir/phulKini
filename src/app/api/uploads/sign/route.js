export const dynamic = 'force-dynamic';
import { requireRole } from '@/lib/security/auth';
import { checkRateLimit, getClientIp } from '@/lib/security/rateLimit';
import { createSignedUploadParams } from '@/server/uploads/cloudinaryUpload';
import { withApiHandler, OperationalError, successResponse } from '@/lib/errors/apiHandler';

export const POST = withApiHandler(async (request) => {
  const session = await requireRole(request, ['SUPER_ADMIN', 'ADMIN', 'MANAGER', 'EDITOR']);

  const ip = getClientIp(request);
  const rateLimit = await checkRateLimit(`upload_sign:${session.id}:${ip}`, 30, 60);
  if (!rateLimit.allowed) {
    throw new OperationalError('অতিরিক্ত আপলোড অনুরোধ! অনুগ্রহ করে কিছুক্ষণ পর আবার চেষ্টা করুন।', 429);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    throw new OperationalError('ফাইলের তথ্য (fileName, mimeType, fileSize) JSON আকারে প্রদান করুন।', 400);
  }

  const signed = createSignedUploadParams({
    fileName: body?.fileName,
    mimeType: body?.mimeType,
    fileSize: body?.fileSize
  });

  return successResponse(signed);
}, 'UPLOADS_SIGN');
