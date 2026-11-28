export const dynamic = 'force-dynamic';
import { z } from 'zod';
import connectToDatabase from '@/lib/db/mongodb';
import Category from '@/models/Category';
import { requireRole } from '@/lib/security/auth';
import { withApiHandler, successResponse, errorResponse } from '@/lib/errors/apiHandler';

const CategoryCreateSchema = z.object({
  name: z.string().trim().min(2, 'ক্যাটাগরির নাম আবশ্যক').max(100),
  englishName: z.string().trim().max(100).optional().default(''),
  slug: z.string().trim().min(2).max(60).regex(/^[a-z0-9-]+$/i, 'স্লাগ শুধুমাত্র অক্ষর, সংখ্যা ও হাইফেন হতে হবে'),
  icon: z.string().trim().max(20).optional().default('🌸'),
  description: z.string().trim().max(500).optional().default(''),
  image: z.string().trim().max(500).optional().default(''),
  isActive: z.boolean().optional().default(true),
  sortOrder: z.number().int().min(0).max(1000).optional().default(0)
});

export const GET = withApiHandler(async () => {
  await connectToDatabase();
  const categories = await Category.find({ isActive: true }).sort({ sortOrder: 1 }).lean();

  return successResponse({
    categories: categories.map((c) => ({
      ...c,
      id: c._id.toString()
    }))
  });
}, 'CATEGORIES_LIST');

export const POST = withApiHandler(async (request, context, requestId) => {
  await requireRole(request, ['SUPER_ADMIN', 'ADMIN']);

  const body = await request.json();
  const validation = CategoryCreateSchema.safeParse(body);
  if (!validation.success) {
    return errorResponse(
      validation.error.errors[0]?.message || 'অবৈধ ক্যাটাগরি তথ্য',
      400,
      requestId,
      validation.error.errors
    );
  }

  await connectToDatabase();
  const category = await Category.create(validation.data);

  return successResponse(
    {
      category,
      message: 'ক্যাটাগরি সফলভাবে যুক্ত হয়েছে'
    },
    201
  );
}, 'CATEGORIES_CREATE');
