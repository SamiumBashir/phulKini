import connectToDatabase from '../../lib/db/mongodb.js';
import Product from '../../models/Product.js';
import cache from '../../lib/redis/redis.js';
import { logAudit } from '../audit/logAudit.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';
import mongoose from 'mongoose';

export async function deleteProduct(id, actor = null) {
  if (!id || !mongoose.Types.ObjectId.isValid(id)) {
    throw new OperationalError('অবৈধ পণ্য আইডি প্রদান করা হয়েছে।', 400);
  }

  await connectToDatabase();

  const product = await Product.findByIdAndDelete(id);

  if (!product) {
    throw new OperationalError('পণ্যটি খুঁজে পাওয়া যায়নি', 404);
  }

  await cache.delByPrefix('products:').catch(() => {});

  if (actor) {
    await logAudit({
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      action: 'DELETE_PRODUCT',
      resource: 'PRODUCT',
      resourceId: id.toString(),
      metadata: { name: product.name }
    });
  }

  return product;
}
