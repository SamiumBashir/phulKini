import { z } from 'zod';

const ALLOWED_IMAGE_HOSTS = new Set([
  'res.cloudinary.com',
  'images.unsplash.com',
  'plus.unsplash.com',
  'cdn.pixabay.com'
]);

function isSafeProductImageUrl(val) {
  if (typeof val !== 'string') return false;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 1000) return false;

  // Local static image assets under /images/
  if (trimmed.startsWith('/images/')) {
    return !trimmed.includes('..') && /\.(jpg|jpeg|png|webp|avif)$/i.test(trimmed);
  }

  try {
    const url = new URL(trimmed);
    return url.protocol === 'https:' && ALLOWED_IMAGE_HOSTS.has(url.hostname);
  } catch {
    return false;
  }
}

const ProductImageSchema = z.union([
  z.string().refine(isSafeProductImageUrl, 'ছবির ইউআরএল অনুমোদিত নয় (শুধুমাত্র অনুমোদিত HTTPS বা /images/ পাথ দিন)'),
  z.object({
    url: z.string().refine(isSafeProductImageUrl, 'ছবির ইউআরএল অনুমোদিত নয়'),
    publicId: z.string().max(300).optional().default(''),
    alt: z.string().max(200).optional().default('ফুল কিনি ফুলের তোড়া')
  })
]);

const ProductFieldSchema = z.object({
  name: z.string().min(2, 'বাংলা নাম আবশ্যক').max(150),
  englishName: z.string().max(150).optional(),
  category: z.string().min(1, 'ক্যাটাগরি আবশ্যক').max(60),
  categoryName: z.string().max(100).optional(),
  price: z.number().positive('মূল্য ধনাত্মক সংখ্যা হতে হবে').max(1000000),
  originalPrice: z.number().positive().max(1000000).nullable().optional(),
  compareAtPrice: z.number().positive().max(1000000).nullable().optional(),
  stock: z.number().int().min(0, 'স্টক ঋণাত্মক হতে পারবে না').max(100000),
  images: z.array(ProductImageSchema).min(1, 'কমপক্ষে ১টি বৈধ ছবি আবশ্যক').max(10),
  shortDescription: z.string().max(500).optional(),
  description: z.string().max(3000).optional(),
  stemCount: z.string().max(200).optional(),
  lifespan: z.string().max(100).optional(),
  fragrance: z.string().max(200).optional(),
  wrapping: z.string().max(200).optional(),
  occasions: z.array(z.string().max(50)).max(20),
  isFeatured: z.boolean(),
  isBestseller: z.boolean(),
  isNew: z.boolean(),
  isAvailable: z.boolean(),
  inStock: z.boolean()
});

export const ProductCreateSchema = ProductFieldSchema.extend({
  englishName: ProductFieldSchema.shape.englishName.default(''),
  categoryName: ProductFieldSchema.shape.categoryName.default('ফুলের তোড়া'),
  stock: ProductFieldSchema.shape.stock.default(50),
  shortDescription: ProductFieldSchema.shape.shortDescription.default(''),
  description: ProductFieldSchema.shape.description.default(''),
  stemCount: ProductFieldSchema.shape.stemCount.default('১২টি তাজা ফুল ও ফিলার'),
  lifespan: ProductFieldSchema.shape.lifespan.default('৫-৭ দিন'),
  fragrance: ProductFieldSchema.shape.fragrance.default('মিষ্টি প্রাকৃতিক সুবাস'),
  wrapping: ProductFieldSchema.shape.wrapping.default('সিগনেচার বার্গান্ডি ম্যাট র‍্যাপিং'),
  occasions: ProductFieldSchema.shape.occasions.default(['love', 'birthday']),
  isFeatured: ProductFieldSchema.shape.isFeatured.default(false),
  isBestseller: ProductFieldSchema.shape.isBestseller.default(false),
  isNew: ProductFieldSchema.shape.isNew.default(true),
  isAvailable: ProductFieldSchema.shape.isAvailable.default(true),
  inStock: ProductFieldSchema.shape.inStock.default(true)
});

export const ProductUpdateSchema = ProductFieldSchema.partial();
