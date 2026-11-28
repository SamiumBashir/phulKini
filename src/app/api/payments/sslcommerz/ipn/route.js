export const dynamic = 'force-dynamic';
import { NextResponse } from 'next/server';
import {
  validateSSLCommerzTransaction,
  failPendingPaymentOrder
} from '@/server/payments/sslcommerz';
import connectToDatabase from '@/lib/db/mongodb';

function getStringField(formData, key) {
  const val = formData.get(key);
  return typeof val === 'string' ? val.trim() : '';
}

export async function POST(request) {
  try {
    const formData = await request.formData();
    const valId = getStringField(formData, 'val_id');
    const tranId = getStringField(formData, 'tran_id').toUpperCase();
    const status = getStringField(formData, 'status').toUpperCase();

    if (!tranId) {
      return NextResponse.json(
        { success: false, message: 'Missing transaction identifier' },
        { status: 400 }
      );
    }

    if (status === 'FAILED' || status === 'CANCELLED') {
      await connectToDatabase();
      const failRes = await failPendingPaymentOrder({
        orderNumber: tranId,
        note: `IPN নোটিফিকেশন: পেমেন্ট ${status}`,
        updatedBy: 'SSLCOMMERZ_IPN'
      });

      return NextResponse.json({
        success: true,
        alreadyPaid: failRes.alreadyPaid,
        message: failRes.alreadyPaid ? 'Order already paid; failure ignored' : 'IPN failure processed'
      });
    }

    if (!valId) {
      return NextResponse.json(
        { success: false, message: 'Missing val_id parameter' },
        { status: 400 }
      );
    }

    const result = await validateSSLCommerzTransaction({ valId, tranId });
    return NextResponse.json(
      {
        success: result.valid,
        alreadyPaid: Boolean(result.alreadyPaid),
        message: result.valid ? 'IPN processed' : result.message
      },
      { status: result.valid ? 200 : result.statusCode || 400 }
    );
  } catch (error) {
    console.error('SSLCOMMERZ IPN error:', error.message);
    return NextResponse.json(
      { success: false, message: 'IPN internal processing error' },
      { status: 500 }
    );
  }
}
