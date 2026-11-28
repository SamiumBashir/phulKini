import bcrypt from 'bcryptjs';
import connectToDatabase from '../lib/db/mongodb.js';
import User from '../models/User.js';
import Product from '../models/Product.js';
import Category from '../models/Category.js';
import Coupon from '../models/Coupon.js';
import { PRODUCTS } from '../data/products.js';
import { CATEGORIES } from '../data/categories.js';

const FORBIDDEN_WEAK_PASSWORDS = new Set([
  'admin123',
  'password',
  'password123',
  '123456',
  '12345678',
  'phulkini123',
  'PhulKini@Admin2026Secure!'
]);

export function validateAdminSeedConfig(envMap = process.env) {
  const adminEmail = (envMap.INITIAL_ADMIN_EMAIL || '').trim().toLowerCase();
  const adminPassword = envMap.INITIAL_ADMIN_PASSWORD || '';

  if (!adminEmail || !/^\S+@\S+\.\S+$/.test(adminEmail)) {
    throw new Error('[SEED ERROR] Valid INITIAL_ADMIN_EMAIL environment variable is required.');
  }

  if (
    !adminPassword ||
    adminPassword.length < 12 ||
    FORBIDDEN_WEAK_PASSWORDS.has(adminPassword) ||
    !/[A-Z]/.test(adminPassword) ||
    !/[a-z]/.test(adminPassword) ||
    !/[0-9]/.test(adminPassword)
  ) {
    throw new Error(
      '[SEED ERROR] INITIAL_ADMIN_PASSWORD must be >= 12 characters with uppercase, lowercase, and numeric characters, and must not be a default/weak password.'
    );
  }

  return {
    email: adminEmail,
    password: adminPassword,
    name: (envMap.INITIAL_ADMIN_NAME || 'ফুল কিনি সুপার অ্যাডমিন').trim(),
    phone: (envMap.INITIAL_ADMIN_PHONE || '').trim()
  };
}

export async function seedDatabase() {
  console.log('🌱 Starting Phul Kini database seed...');
  const adminConfig = validateAdminSeedConfig(process.env);
  await connectToDatabase();

  // 1. Seed Super Admin (no weak or hardcoded default passwords)
  const existingAdmin = await User.findOne({ email: adminConfig.email });

  if (!existingAdmin) {
    const passwordHash = await bcrypt.hash(adminConfig.password, 12);
    await User.create({
      name: adminConfig.name,
      email: adminConfig.email,
      passwordHash,
      role: 'SUPER_ADMIN',
      phone: adminConfig.phone,
      isActive: true
    });
    console.log('✅ Super Admin created (Role: SUPER_ADMIN)');
  } else {
    console.log('ℹ️ Super Admin account already exists');
  }

  // 2. Seed Categories
  const existingCategoriesCount = await Category.countDocuments();
  if (existingCategoriesCount === 0) {
    const categoryDocs = CATEGORIES.filter((c) => c.slug !== 'all').map((c, idx) => ({
      name: c.name,
      englishName: c.englishName || '',
      slug: c.slug,
      icon: c.icon || '🌸',
      description: c.description || '',
      isActive: true,
      sortOrder: idx
    }));
    await Category.insertMany(categoryDocs);
    console.log(`✅ Seeded ${categoryDocs.length} floral categories`);
  }

  // 3. Seed Products
  const existingProductsCount = await Product.countDocuments();
  if (existingProductsCount === 0) {
    const productDocs = PRODUCTS.map((p) => {
      const images =
        p.images && p.images.length > 0
          ? p.images
          : [p.image || '/images/products/midnight-romance.jpg'];

      return {
        name: p.name,
        englishName: p.englishName || '',
        slug: p.slug || p.id,
        category: p.category || 'bouquets',
        categoryName: p.categoryName || 'ফুলের তোড়া',
        price: p.price,
        originalPrice: p.originalPrice || null,
        compareAtPrice: p.originalPrice || null,
        discountPercent: p.discountPercent || 0,
        images,
        stock: 50,
        isAvailable: true,
        inStock: true,
        isFeatured: !!p.isFeatured,
        isBestseller: !!p.isBestseller,
        isNew: !!p.isNew,
        shortDescription: p.shortDescription || '',
        description: p.description || p.shortDescription || '',
        stemCount: p.stemCount || '১২টি তাজা ফুল ও ফিলার',
        lifespan: p.lifespan || '৫-৭ দিন',
        fragrance: p.fragrance || 'মিষ্টি প্রাকৃতিক সুবাস',
        wrapping: p.wrapping || 'সিগনেচার বার্গান্ডি ম্যাট র‍্যাপিং',
        occasions: p.occasions || ['love', 'birthday'],
        rating: p.rating || 5.0,
        reviewsCount: p.reviewsCount || 0,
        tags: [p.category, ...(p.occasions || [])]
      };
    });

    await Product.insertMany(productDocs);
    console.log(`✅ Seeded ${productDocs.length} boutique floral products`);
  }

  // 4. Seed Coupons
  const existingCouponsCount = await Coupon.countDocuments();
  if (existingCouponsCount === 0) {
    const initialCoupons = [
      {
        code: 'PHUL10',
        type: 'percentage',
        value: 10,
        minOrderAmount: 1500,
        maxDiscount: 1000,
        usageLimit: 1000,
        isActive: true,
        description: 'যেকোনো অর্ডারে ১০% মূল্যছাড় (সর্বোচ্চ ৳১,০০০)'
      },
      {
        code: 'BOSONTO20',
        type: 'percentage',
        value: 20,
        minOrderAmount: 3000,
        maxDiscount: 2000,
        usageLimit: 500,
        isActive: true,
        description: 'বসন্ত স্পেশাল ২০% ছাড় (ন্যূনতম অর্ডার ৳৩,০০০)'
      },
      {
        code: 'LOVE2026',
        type: 'fixed',
        value: 500,
        minOrderAmount: 4000,
        maxDiscount: 500,
        usageLimit: 250,
        isActive: true,
        description: '৳৪,০০০+ অর্ডারে ফ্ল্যাট ৳৫০০ ইনস্ট্যান্ট ছাড়'
      }
    ];

    await Coupon.insertMany(initialCoupons);
    console.log(`✅ Seeded ${initialCoupons.length} live discount coupons`);
  }

  console.log('🌸 Database seed completed successfully!');
}

if (process.argv[1] && process.argv[1].endsWith('seed.js')) {
  seedDatabase()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error('❌ Seed error:', err.message);
      process.exit(1);
    });
}
