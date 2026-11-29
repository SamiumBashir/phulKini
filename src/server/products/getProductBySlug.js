import connectToDatabase from '../../lib/db/mongodb.js';
import Product from '../../models/Product.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';
import mongoose from 'mongoose';

export async function getProductBySlug(slugOrId) {
  if (!slugOrId || typeof slugOrId !== 'string' || slugOrId.trim().length > 150) {
    return null;
  }

  try {
    await connectToDatabase();
  } catch {
    throw new OperationalError('পণ্যের তথ্য লোড করতে ডাটাবেজ সংযোগে সমস্যা হয়েছে।', 503);
  }

  const clean = slugOrId.trim();
  const isObjectId = mongoose.Types.ObjectId.isValid(clean);
  const query = isObjectId
    ? { $or: [{ _id: clean }, { slug: clean.toLowerCase() }] }
    : { slug: clean.toLowerCase() };

  const product = await Product.findOne(query).lean();
  if (!product) {
    return null;
  }

  return {
    ...product,
    id: product._id.toString()
  };
}
