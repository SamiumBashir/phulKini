import connectToDatabase from '../../lib/db/mongodb.js';
import Product from '../../models/Product.js';
import cache from '../../lib/redis/redis.js';
import { logAudit } from '../audit/logAudit.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';
import mongoose from 'mongoose';

export async function updateProduct(id, updateData, actor = null, deps = {}) {
  const {
    connectFn = connectToDatabase,
    productModel = Product,
    cacheClient = cache,
    auditLogger = logAudit
  } = deps;

  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    throw new OperationalError('অবৈধ পণ্য আইডি প্রদান করা হয়েছে।', 400);
  }

  await connectFn();

  // Load and call .save() so pre('save') recalculates inStock and discountPercent atomically
  const product = await productModel.findById(id);
  if (!product) {
    throw new OperationalError('পণ্যটি খুঁজে পাওয়া যায়নি', 404);
  }

  const allowedUpdates = Object.fromEntries(
    Object.entries(updateData || {}).filter(
      ([key, value]) => key !== '_id' && key !== 'id' && key !== 'inStock' && value !== undefined
    )
  );

  // Keep compareAtPrice synchronized when originalPrice is changed or cleared to null
  if ('originalPrice' in allowedUpdates && !('compareAtPrice' in allowedUpdates)) {
    allowedUpdates.compareAtPrice = allowedUpdates.originalPrice;
  }

  Object.assign(product, allowedUpdates);
  await product.save();

  await cacheClient.delByPrefix('products:').catch(() => {});

  if (actor) {
    await auditLogger({
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      action: 'UPDATE_PRODUCT',
      resource: 'PRODUCT',
      resourceId: product._id.toString(),
      metadata: { name: product.name, updateFields: Object.keys(allowedUpdates) }
    });
  }

  return {
    ...product.toObject(),
    id: product._id.toString()
  };
}
