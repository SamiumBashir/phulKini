import connectToDatabase from '../../lib/db/mongodb.js';
import Product from '../../models/Product.js';
import Coupon from '../../models/Coupon.js';
import { validateCoupon } from '../coupons/validateCoupon.js';
import { BUILDER_OPTIONS } from '../../data/builderOptions.js';
import { SITE_CONFIG } from '../../lib/config/siteConfig.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';
import mongoose from 'mongoose';

const VALID_DELIVERY_ZONES = new Set(['dhaka_inside', 'dhaka_express', 'dhaka_midnight']);

/**
 * Validate and calculate custom bouquet price strictly from server BUILDER_OPTIONS.
 * Rejects any invalid flower ID, size ID, wrapping ID, add-on ID, duplicate add-ons,
 * zero-stem configurations, or invalid stem counts — never silently substituting defaults.
 */
function calculateCustomBouquetItem(item, quantity) {
  const config = item.customBouquetConfig;
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new OperationalError('কাস্টম তোড়ার কনফিগারেশন সঠিক নয়। অনুগ্রহ করে আবার সাজিয়ে নিন।', 400);
  }

  // 1. Validate selected flowers and stem counts strictly
  const selectedFlowers = config.flowers;
  if (!selectedFlowers || typeof selectedFlowers !== 'object' || Array.isArray(selectedFlowers)) {
    throw new OperationalError('কাস্টম তোড়ায় অন্তত ১টি বৈধ ফুল নির্বাচন করুন।', 400);
  }

  let calculatedFlowerCost = 0;
  let totalStems = 0;
  const flowerBreakdown = [];

  for (const [flowerId, rawCount] of Object.entries(selectedFlowers)) {
    if (typeof flowerId !== 'string' || !flowerId.trim()) {
      throw new OperationalError('অবৈধ ফুলের আইডি প্রদান করা হয়েছে।', 400);
    }

    const flowerDef = BUILDER_OPTIONS.flowers.find((f) => f.id === flowerId);
    if (!flowerDef) {
      throw new OperationalError(`নির্বাচিত ফুলটি (“${flowerId}”) পাওয়া যায়নি।`, 400);
    }

    if (typeof rawCount !== 'number' || !Number.isInteger(rawCount) || rawCount < 0 || rawCount > 200) {
      throw new OperationalError(`“${flowerDef.name}” এর স্টেম সংখ্যা সঠিক নয় (০ থেকে ২০০ এর মধ্যে পূর্ণসংখ্যা দিন)।`, 400);
    }

    if (rawCount > 0) {
      const cost = flowerDef.pricePerStem * rawCount;
      calculatedFlowerCost += cost;
      totalStems += rawCount;
      flowerBreakdown.push({
        id: flowerDef.id,
        name: flowerDef.name,
        count: rawCount,
        pricePerStem: flowerDef.pricePerStem,
        subtotal: cost
      });
    }
  }

  if (totalStems <= 0) {
    throw new OperationalError('কাস্টম তোড়ায় কমপক্ষে ১টি ফুল নির্বাচন করা আবশ্যক।', 400);
  }

  // 2. Validate size strictly (no silent fallback)
  const sizeId = config.sizeId;
  if (typeof sizeId !== 'string' || !sizeId.trim()) {
    throw new OperationalError('কাস্টম তোড়ার সাইজ নির্বাচন করা আবশ্যক।', 400);
  }
  const sizeDef = BUILDER_OPTIONS.sizes.find((s) => s.id === sizeId);
  if (!sizeDef) {
    throw new OperationalError('অবৈধ তোড়ার সাইজ নির্বাচন করা হয়েছে।', 400);
  }
  const sizeCost = sizeDef.basePrice;

  // 3. Validate wrapping strictly (no silent fallback)
  const wrappingId = config.wrappingId;
  if (typeof wrappingId !== 'string' || !wrappingId.trim()) {
    throw new OperationalError('কাস্টম তোড়ার র‍্যাপিং স্টাইল নির্বাচন করা আবশ্যক।', 400);
  }
  const wrappingDef = BUILDER_OPTIONS.wrappings.find((w) => w.id === wrappingId);
  if (!wrappingDef) {
    throw new OperationalError('অবৈধ র‍্যাপিং স্টাইল নির্বাচন করা হয়েছে।', 400);
  }
  const wrappingCost = wrappingDef.price;

  // 4. Validate paletteId & cardDesign if supplied
  let paletteName = '';
  if (config.paletteId !== undefined && config.paletteId !== null && config.paletteId !== '') {
    const paletteDef = BUILDER_OPTIONS.colorPalettes.find((p) => p.id === config.paletteId);
    if (!paletteDef) {
      throw new OperationalError('অবৈধ কালার প্যালেট নির্বাচন করা হয়েছে।', 400);
    }
    paletteName = paletteDef.name;
  }

  if (config.cardDesign !== undefined && config.cardDesign !== null && config.cardDesign !== '') {
    const cardDef = BUILDER_OPTIONS.cards.find((c) => c.id === config.cardDesign);
    if (!cardDef) {
      throw new OperationalError('অবৈধ গ্রিটিং কার্ড ডিজাইন নির্বাচন করা হয়েছে।', 400);
    }
  }

  // 5. Validate add-ons strictly (no silent drop, no duplicates)
  const rawAddOnIds = config.addOnIds === undefined ? [] : config.addOnIds;
  if (!Array.isArray(rawAddOnIds)) {
    throw new OperationalError('অ্যাড-অন তালিকা সঠিক নয়।', 400);
  }
  if (new Set(rawAddOnIds).size !== rawAddOnIds.length) {
    throw new OperationalError('একই অ্যাড-অন একাধিকবার যুক্ত করা হয়েছে।', 400);
  }

  let addOnsCost = 0;
  const addOnBreakdown = [];

  for (const addOnId of rawAddOnIds) {
    if (typeof addOnId !== 'string' || !addOnId.trim()) {
      throw new OperationalError('অবৈধ অ্যাড-অন আইডি প্রদান করা হয়েছে।', 400);
    }
    const addOnDef = BUILDER_OPTIONS.addOns.find((a) => a.id === addOnId);
    if (!addOnDef) {
      throw new OperationalError(`নির্বাচিত অ্যাড-অন (“${addOnId}”) পাওয়া যায়নি।`, 400);
    }
    addOnsCost += addOnDef.price;
    addOnBreakdown.push({
      id: addOnDef.id,
      name: addOnDef.name,
      price: addOnDef.price
    });
  }

  // 6. Authoritative server unit price
  const unitPrice = calculatedFlowerCost + sizeCost + wrappingCost + addOnsCost;
  if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
    throw new OperationalError('কাস্টম তোড়ার মূল্য হিসাব করা সম্ভব হয়নি।', 400);
  }

  const itemSubtotal = unitPrice * quantity;
  const recipientName = typeof config.recipientName === 'string' ? config.recipientName.trim().slice(0, 100) : '';
  const giftMessage = typeof config.customMessage === 'string' ? config.customMessage.trim().slice(0, 500) : '';

  return {
    itemSubtotal,
    verifiedItem: {
      productId: null,
      nameSnapshot: paletteName ? `কাস্টম তোড়া (${paletteName})` : `কাস্টম তোড়া (${sizeDef.name})`,
      englishNameSnapshot: 'Custom Tailored Bouquet',
      imageSnapshot: wrappingDef.image || '/images/products/midnight-romance.jpg',
      unitPrice,
      quantity,
      subtotal: itemSubtotal,
      customBouquetDetails: {
        size: sizeDef.name,
        sizeId: sizeDef.id,
        totalStems,
        wrapping: wrappingDef.name,
        wrappingId: wrappingDef.id,
        palette: paletteName || null,
        flowers: flowerBreakdown,
        addOns: addOnBreakdown,
        recipientName,
        giftMessage
      }
    }
  };
}

/**
 * Calculate authoritative order pricing strictly on the server against MongoDB.
 * Never trusts client prices, discounts, delivery fees, or totals, and never falls
 * back to static fake catalog data on database errors.
 *
 * @param {Object} params
 * @param {Array} params.items - Cart items
 * @param {string|null} [params.couponCode] - Coupon code
 * @param {string} [params.deliveryZone='dhaka_inside'] - Selected delivery zone
 * @param {Object|null} [params.session=null] - Optional Mongoose ClientSession
 * @returns {Promise<{ verifiedItems: Array, pricing: Object, coupon: Object|null }>}
 */
export async function calculateOrder({
  items = [],
  couponCode = null,
  deliveryZone = 'dhaka_inside',
  session = null,
  productModel = Product,
  couponModel = Coupon,
  connectFn = connectToDatabase
}) {
  if (!items || !Array.isArray(items) || items.length === 0) {
    throw new OperationalError('কার্ট খালি! অনুগ্রহ করে পণ্য যুক্ত করুন।', 400);
  }

  if (!VALID_DELIVERY_ZONES.has(deliveryZone)) {
    throw new OperationalError('অবৈধ ডেলিভারি জোন নির্বাচন করা হয়েছে।', 400);
  }

  const needsDatabase =
    items.some((item) => !item?.customBouquetConfig) ||
    Boolean(couponCode && typeof couponCode === 'string' && couponCode.trim());

  if (needsDatabase) {
    try {
      await connectFn();
    } catch {
      throw new OperationalError('ডাটাবেজ সংযোগে সমস্যা হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।', 503);
    }
  }

  let subtotal = 0;
  const verifiedItems = [];
  const requestedQtyByProductId = new Map();

  for (const item of items) {
    if (!item || typeof item !== 'object') {
      throw new OperationalError('অর্ডারের পণ্যের তথ্য সঠিক নয়।', 400);
    }

    const quantity = Number(item.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 100) {
      throw new OperationalError('পণ্যের পরিমাণ অবশ্যই ১ থেকে ১০০ এর মধ্যে পূর্ণসংখ্যা হতে হবে।', 400);
    }

    if (item.customBouquetConfig) {
      const customResult = calculateCustomBouquetItem(item, quantity);
      subtotal += customResult.itemSubtotal;
      verifiedItems.push(customResult.verifiedItem);
      continue;
    }

    // Standard catalog product — strictly resolved from MongoDB (never static fallback)
    if (!item.productId || typeof item.productId !== 'string') {
      throw new OperationalError('অর্ডারের পণ্যের তালিকা সঠিক নয়। অনুগ্রহ করে আবার চেষ্টা করুন।', 400);
    }

    const cleanProductId = item.productId.trim();
    let dbProduct = null;

    if (mongoose.Types.ObjectId.isValid(cleanProductId)) {
      dbProduct = await productModel.findById(cleanProductId).session(session);
    } else {
      dbProduct = await productModel.findOne({ slug: cleanProductId }).session(session);
    }

    if (!dbProduct || !dbProduct.isAvailable) {
      throw new OperationalError(
        `দুঃখিত, “${dbProduct?.name || item.name || 'পণ্যটি'}” বর্তমানে কেনাকাটার জন্য উপলব্ধ নেই।`,
        400
      );
    }

    const pidKey = dbProduct._id.toString();
    const cumulativeQty = (requestedQtyByProductId.get(pidKey) || 0) + quantity;
    requestedQtyByProductId.set(pidKey, cumulativeQty);

    if (dbProduct.stock < cumulativeQty) {
      throw new OperationalError(
        `দুঃখিত, “${dbProduct.name}” এর পর্যাপ্ত স্টক নেই (মওজুদ: ${dbProduct.stock}টি, নির্বাচিত: ${cumulativeQty}টি)।`,
        400
      );
    }

    const unitPrice = Math.round(dbProduct.price);
    if (!Number.isFinite(unitPrice) || unitPrice <= 0) {
      throw new OperationalError(`“${dbProduct.name}” এর মূল্য সঠিক নয়।`, 500);
    }

    const itemSubtotal = unitPrice * quantity;
    subtotal += itemSubtotal;

    const imageSnapshot =
      Array.isArray(dbProduct.images) && dbProduct.images.length > 0
        ? typeof dbProduct.images[0] === 'string'
          ? dbProduct.images[0]
          : dbProduct.images[0]?.url || ''
        : '';

    verifiedItems.push({
      productId: dbProduct._id,
      nameSnapshot: dbProduct.name,
      englishNameSnapshot: dbProduct.englishName || '',
      imageSnapshot,
      unitPrice,
      quantity,
      subtotal: itemSubtotal,
      customBouquetDetails: null
    });
  }

  // Authoritative Delivery Fee calculation
  let deliveryFee = SITE_CONFIG.delivery.standardFeeDhaka;
  if (subtotal >= SITE_CONFIG.delivery.freeThreshold) {
    deliveryFee = 0;
  } else if (deliveryZone === 'dhaka_express') {
    deliveryFee = SITE_CONFIG.delivery.expressFeeDhaka;
  } else if (deliveryZone === 'dhaka_midnight') {
    deliveryFee = SITE_CONFIG.delivery.midnightFeeDhaka;
  }

  // Validate coupon server-side
  let discount = 0;
  let validatedCoupon = null;

  if (couponCode && typeof couponCode === 'string' && couponCode.trim()) {
    const couponResult = await validateCoupon({
      code: couponCode,
      orderSubtotal: subtotal,
      session,
      couponModel,
      connectFn
    });

    if (!couponResult.valid) {
      throw new OperationalError(couponResult.message || 'অবৈধ কুপন কোড!', 400);
    }

    discount = Math.round(couponResult.discount);
    validatedCoupon = {
      code: couponResult.code,
      discount
    };
  }

  const grandTotal = Math.max(0, subtotal + deliveryFee - discount);

  return {
    verifiedItems,
    pricing: {
      subtotal,
      discount,
      deliveryFee,
      total: grandTotal
    },
    coupon: validatedCoupon
  };
}
