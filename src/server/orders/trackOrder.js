import connectToDatabase from '../../lib/db/mongodb.js';
import Order from '../../models/Order.js';
import { normalizePhone } from '../../lib/security/orderAccess.js';
import { OperationalError } from '../../lib/errors/apiHandler.js';

export async function trackOrder({
  orderNumber,
  phone,
  orderModel = Order,
  connectFn = connectToDatabase
}) {
  if (!orderNumber || typeof orderNumber !== 'string' || !phone || typeof phone !== 'string') {
    throw new OperationalError('অর্ডার নম্বর এবং মোবাইল নম্বর উভয়ই আবশ্যক', 400);
  }

  const cleanOrderNum = orderNumber.trim().toUpperCase();
  if (!/^PK-[A-Z0-9]{4,20}$/.test(cleanOrderNum)) {
    return null;
  }

  const normalizedInputPhone = normalizePhone(phone);
  if (normalizedInputPhone.length < 11) {
    throw new OperationalError('১১ ডিজিটের সঠিক মোবাইল নম্বর প্রদান করুন', 400);
  }

  await connectFn();

  // Lookup strictly by exact indexed orderNumber (never regex), then verify normalized phone
  const order = await orderModel.findOne({ orderNumber: cleanOrderNum }).lean();

  if (!order) {
    return null;
  }

  const customerPhone = normalizePhone(order.customer?.phone || '');
  const deliveryPhone = normalizePhone(order.delivery?.phone || '');

  if (normalizedInputPhone !== customerPhone && normalizedInputPhone !== deliveryPhone) {
    return null;
  }

  // Return minimal safe public tracking payload (protect street address, email, phone, gift message)
  return {
    orderNumber: order.orderNumber,
    recipientName: order.delivery?.name || order.customer?.name || '',
    area: order.delivery?.area || '',
    city: order.delivery?.city || '',
    deliveryDate: order.delivery?.date || '',
    timeSlot: order.delivery?.timeSlot || '',
    status: order.status,
    statusHistory: (order.statusHistory || []).map((entry) => ({
      status: entry.status,
      timestamp: entry.timestamp,
      note: entry.note
    })),
    items: (order.items || []).map((it) => ({
      name: it.nameSnapshot,
      image: it.imageSnapshot,
      quantity: it.quantity,
      price: it.unitPrice,
      subtotal: it.subtotal
    })),
    pricing: order.pricing,
    paymentMethod: order.payment?.method || 'cod',
    paymentStatus: order.payment?.status || 'UNPAID',
    createdAt: order.createdAt
  };
}
