import { z } from 'zod';
import { normalizePhone } from '../security/orderAccess.js';

export const CustomBouquetConfigSchema = z.object({
  flowers: z.record(z.string().min(1).max(60), z.number().int().min(0).max(200)),
  sizeId: z.string().min(1).max(60),
  wrappingId: z.string().min(1).max(60),
  paletteId: z.string().max(60).optional(),
  addOnIds: z.array(z.string().min(1).max(60)).max(10).optional().default([]),
  cardDesign: z.string().max(60).optional(),
  recipientName: z.string().max(100).optional().default(''),
  customMessage: z.string().max(500).optional().default('')
});

export const OrderItemInputSchema = z.object({
  productId: z.string().max(120).nullable().optional(),
  name: z.string().min(1, 'পণ্যের নাম আবশ্যক').max(200),
  englishName: z.string().max(200).optional().default(''),
  image: z.string().max(1000).optional(),
  images: z.array(z.string().max(1000)).max(10).optional(),
  price: z.number().optional(), // Server recalculates authoritatively
  quantity: z.number().int().min(1, 'পরিমাণ কমপক্ষে ১ হতে হবে').max(100),
  customBouquetConfig: CustomBouquetConfigSchema.optional(),
  customDetails: z.any().optional()
});

export const OrderCreateSchema = z.object({
  items: z.array(OrderItemInputSchema).min(1, 'কার্ট খালি হতে পারবে না').max(50),
  delivery: z.object({
    name: z.string().trim().min(2, 'পূর্ণ নাম আবশ্যক').max(100),
    phone: z
      .string()
      .trim()
      .refine((val) => normalizePhone(val).length >= 11, '১১ ডিজিটের সঠিক মোবাইল নম্বর আবশ্যক')
      .refine((val) => val.length <= 20, 'ফোন নম্বর সর্বাধিক ২০ অক্ষরের হতে পারবে'),
    altPhone: z.string().trim().max(20).optional().default(''),
    email: z.string().trim().email('সঠিক ইমেইল দিন').optional().or(z.literal('')).default(''),
    address: z.string().trim().min(5, 'বিস্তারিত ঠিকানা আবশ্যক').max(300),
    area: z.string().trim().max(100).default('বনানী'),
    city: z.string().trim().max(100).default('ঢাকা'),
    zone: z.enum(['dhaka_inside', 'dhaka_express', 'dhaka_midnight']).default('dhaka_inside'),
    date: z
      .string()
      .trim()
      .regex(/^\d{4}-\d{2}-\d{2}$/, 'সঠিক ডেলিভারি তারিখ (YYYY-MM-DD) দিন'),
    timeSlot: z.string().trim().max(50).default('morning'),
    giftMessage: z.string().trim().max(500).optional().default(''),
    instructions: z.string().trim().max(500).optional().default('')
  }),
  couponCode: z.string().trim().max(50).nullable().optional(),
  paymentMethod: z.enum(['bkash', 'nagad', 'card', 'cod']).default('cod')
});
