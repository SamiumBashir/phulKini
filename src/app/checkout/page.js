import React, { Suspense } from 'react';
import CheckoutView from '@/components/checkout/CheckoutView';

export const metadata = {
  title: 'চেকআউট | ফুল কিনি',
  description: 'নিরাপদ এবং দ্রুত পেমেন্ট সম্পন্ন করুন।'
};

export default function CheckoutPage() {
  return (
    <Suspense
      fallback={
        <div className="max-w-container mx-auto px-4 py-20 text-center font-bengali text-main-muted">
          <div className="w-10 h-10 border-2 border-primary border-t-transparent rounded-full animate-spin mx-auto mb-3" />
          <p className="text-sm">চেকআউট লোড হচ্ছে...</p>
        </div>
      }
    >
      <CheckoutView />
    </Suspense>
  );
}
