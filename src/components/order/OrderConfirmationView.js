'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { useCart } from '@/context/CartContext';
import { formatBengaliPrice, toBengaliNumber, formatBengaliDate } from '@/utils/bengaliUtils';
import {
  CheckCircle2,
  Truck,
  Heart,
  Clock,
  Printer,
  ShoppingBag,
  Sparkles,
  Flower2,
  AlertCircle,
  XCircle,
  RefreshCw,
  CreditCard,
  Loader2
} from 'lucide-react';

export default function OrderConfirmationView() {
  const searchParams = useSearchParams();
  const urlOrderId = searchParams.get('orderId');
  const { clearCart } = useCart();

  const [order, setOrder] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [isRetryingPayment, setIsRetryingPayment] = useState(false);

  const clearCartRef = useRef(clearCart);
  clearCartRef.current = clearCart;
  const hasClearedCartRef = useRef(false);

  const getStoredOrderToken = (orderNum) => {
    if (!orderNum) return null;
    try {
      return sessionStorage.getItem(`phulkini_order_token_${orderNum}`);
    } catch {
      return null;
    }
  };

  const fetchVerifiedOrder = useCallback(async () => {
    if (!urlOrderId) {
      setIsLoading(false);
      setLoadError('অর্ডার নম্বর পাওয়া যায়নি।');
      return;
    }

    setIsLoading(true);
    setLoadError('');

    try {
      const token = getStoredOrderToken(urlOrderId);
      const headers = token ? { 'x-order-token': token } : {};
      const res = await fetch(`/api/orders/${encodeURIComponent(urlOrderId)}`, {
        headers,
        cache: 'no-store'
      });

      const data = await res.json();

      if (!res.ok || !data.success || !data.order) {
        setOrder(null);
        setLoadError(
          data.message ||
          'অর্ডারটি যাচাই করা যায়নি। অনুগ্রহ করে অর্ডার নম্বর ও মোবাইল নম্বর দিয়ে ট্র্যাক করুন।'
        );
        return;
      }

      const dbOrd = data.order;
      setOrder(dbOrd);

      // Clear local cart once server confirms order is either COD-confirmed or online-paid
      const isOnlinePaid = dbOrd.payment?.status === 'PAID';
      const isConfirmedCod = dbOrd.payment?.method === 'cod' && dbOrd.status === 'CONFIRMED';
      if ((isOnlinePaid || isConfirmedCod) && !hasClearedCartRef.current) {
        hasClearedCartRef.current = true;
        clearCartRef.current();
      }
    } catch {
      setOrder(null);
      setLoadError('অর্ডারের তথ্য লোড করতে সমস্যা হয়েছে। অনুগ্রহ করে আবার চেষ্টা করুন।');
    } finally {
      setIsLoading(false);
    }
  }, [urlOrderId]);

  useEffect(() => {
    fetchVerifiedOrder();
  }, [fetchVerifiedOrder]);

  const handleRetryOnlinePayment = async () => {
    if (!order || isRetryingPayment) return;
    setIsRetryingPayment(true);
    try {
      const token = getStoredOrderToken(order.orderNumber);
      const res = await fetch('/api/payments/sslcommerz/init', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { 'x-order-token': token } : {})
        },
        body: JSON.stringify({ orderId: order.orderNumber })
      });
      const data = await res.json();
      if (res.ok && data.success && data.gatewayUrl) {
        window.location.href = data.gatewayUrl;
      } else {
        setLoadError(data.message || 'পেমেন্ট গেটওয়ে চালু করা সম্ভব হয়নি।');
      }
    } catch {
      setLoadError('পেমেন্ট সার্ভারের সাথে সংযোগ করা যায়নি।');
    } finally {
      setIsRetryingPayment(false);
    }
  };

  if (isLoading) {
    return (
      <div className="py-20 max-w-container mx-auto px-4 text-center font-bengali text-main-muted">
        <Loader2 size={36} className="animate-spin text-primary mx-auto mb-3" />
        <p className="text-sm font-medium">সার্ভার থেকে অর্ডার তথ্য যাচাই করা হচ্ছে...</p>
      </div>
    );
  }

  if (!order || loadError) {
    return (
      <div className="py-16 max-w-xl mx-auto px-4 font-bengali">
        <div className="card-luxury p-8 bg-surface-white text-center space-y-4">
          <div className="w-16 h-16 mx-auto rounded-full bg-amber-50 text-amber-600 flex items-center justify-center">
            <AlertCircle size={34} />
          </div>
          <h1 className="text-xl sm:text-2xl font-bold text-main-text">
            অর্ডারের বিবরণ প্রদর্শন করা যাচ্ছে না
          </h1>
          <p className="text-xs sm:text-sm text-main-muted leading-relaxed">
            {loadError || 'নিরাপত্তার স্বার্থে শুধুমাত্র যাচাইকৃত অর্ডারই এখানে প্রদর্শিত হয়।'}
          </p>
          <div className="flex flex-wrap justify-center gap-3 pt-2">
            <Link href="/track-order" className="btn-primary-burgundy text-xs py-2.5 px-6">
              অর্ডার ট্র্যাকিং পেজে যান
            </Link>
            <Link href="/shop" className="btn-secondary-outline text-xs py-2.5 px-6">
              শপে ফিরে যান
            </Link>
          </div>
        </div>
      </div>
    );
  }

  const orderStatus = order.status;
  const paymentStatus = order.payment?.status || 'UNPAID';
  const paymentMethod = order.payment?.method || 'cod';
  const isOnlineMethod = ['bkash', 'nagad', 'card'].includes(paymentMethod);
  const isPendingPayment =
    orderStatus === 'PENDING_PAYMENT' ||
    (isOnlineMethod && paymentStatus === 'PENDING');
  const isCancelledOrFailed =
    orderStatus === 'CANCELLED' || paymentStatus === 'FAILED';
  const isRefunded = orderStatus === 'REFUNDED' || paymentStatus === 'REFUNDED';
  const isPaidOnline = isOnlineMethod && paymentStatus === 'PAID';
  const isCodOrder = paymentMethod === 'cod' && !isCancelledOrFailed && !isRefunded;

  const getStepNumber = () => {
    if (isPendingPayment || isCancelledOrFailed || isRefunded) return 0;
    if (orderStatus === 'CONFIRMED') return 1;
    if (orderStatus === 'PROCESSING' || orderStatus === 'READY_FOR_DELIVERY') return 2;
    if (orderStatus === 'OUT_FOR_DELIVERY') return 3;
    if (orderStatus === 'DELIVERED') return 4;
    return 1;
  };

  const currentStep = getStepNumber();

  const trackingSteps = [
    {
      id: 1,
      title: 'অর্ডার নিশ্চিত হয়েছে',
      subtitle: 'সিস্টেমে সফলভাবে কনফার্ম সম্পন্ন',
      icon: CheckCircle2
    },
    {
      id: 2,
      title: 'ফ্লোরিস্ট তোড়া সাজাচ্ছেন',
      subtitle: 'তাজা ফুল নির্বাচন ও হস্তশিল্পে র‍্যাপিং',
      icon: Flower2
    },
    {
      id: 3,
      title: 'ডেলিভারির জন্য বের হয়েছে',
      subtitle: 'তাপমাত্রা নিয়ন্ত্রিত বিশেষ বাক্সে রাইডার',
      icon: Truck
    },
    {
      id: 4,
      title: 'ডেলিভারি সম্পন্ন',
      subtitle: 'প্রিয়জনের হাতে উপহার প্রদান',
      icon: Heart
    }
  ];

  const getHeroConfig = () => {
    if (isPendingPayment) {
      return {
        iconBg: 'bg-amber-100 text-amber-700',
        Icon: Clock,
        badge: 'PAYMENT PENDING — পেমেন্ট অপেক্ষমাণ',
        title: 'অর্ডার প্রস্তুত — অনলাইন পেমেন্ট অপেক্ষমাণ ⏳',
        description:
          'আপনার অর্ডারটি তৈরি হয়েছে, তবে সার্ভার-সাইড পেমেন্ট ভেরিফিকেশন এখনো সম্পন্ন হয়নি। পেমেন্ট নিশ্চিত না হওয়া পর্যন্ত অর্ডার কনফার্ম হবে না।'
      };
    }
    if (isCancelledOrFailed) {
      return {
        iconBg: 'bg-red-100 text-red-700',
        Icon: XCircle,
        badge: paymentStatus === 'FAILED' ? 'PAYMENT FAILED — পেমেন্ট ব্যর্থ' : 'CANCELLED — বাতিল',
        title: 'অর্ডারটি বাতিল করা হয়েছে',
        description:
          'পেমেন্ট ব্যর্থ বা অর্ডার বাতিল হওয়ায় এই অর্ডারটি সম্পন্ন হয়নি। চাইলে শপ থেকে পুনরায় অর্ডার করতে পারেন।'
      };
    }
    if (isRefunded) {
      return {
        iconBg: 'bg-slate-100 text-slate-700',
        Icon: AlertCircle,
        badge: 'REFUNDED — রিফান্ড সম্পন্ন',
        title: 'অর্ডারটির অর্থ রিফান্ড করা হয়েছে',
        description:
          'এই অর্ডারটির রিফান্ড প্রক্রিয়া সম্পন্ন হয়েছে। বিস্তারিত জানতে আমাদের সাপোর্টে যোগাযোগ করুন।'
      };
    }
    if (isPaidOnline) {
      return {
        iconBg: 'bg-accent-green-light text-accent-green',
        Icon: CheckCircle2,
        badge: 'PAID & CONFIRMED — পেমেন্ট পরিশোধিত',
        title: 'ধন্যবাদ! আপনার অর্ডার ও পেমেন্ট নিশ্চিত হয়েছে 🌸',
        description:
          'আমরা আপনার পেমেন্ট সফলভাবে যাচাই করেছি এবং অত্যন্ত যত্ন সহকারে তোড়াটি প্রস্তুত করছি।'
      };
    }
    return {
      iconBg: 'bg-accent-green-light text-accent-green',
      Icon: CheckCircle2,
      badge: paymentStatus === 'PAID' ? 'DELIVERED & PAID — সম্পন্ন' : 'CASH ON DELIVERY — কনফার্মড',
      title: 'ধন্যবাদ! আপনার অর্ডার নিশ্চিত হয়েছে 🌸',
      description:
        'আপনার ক্যাশ অন ডেলিভারি অর্ডারটি নিশ্চিত হয়েছে। পণ্য হাতে পাওয়ার পর ডেলিভারি রাইডারের কাছে বিল পরিশোধ করবেন।'
    };
  };

  const hero = getHeroConfig();
  const HeroIcon = hero.Icon;

  const totalLabel = isPaidOnline || (isCodOrder && paymentStatus === 'PAID')
    ? 'সর্বমোট পরিশোধিত'
    : isPendingPayment
      ? 'পরিশোধযোগ্য মোট বিল (অপেক্ষমাণ)'
      : isCodOrder
        ? 'ডেলিভারিতে পরিশোধযোগ্য বিল (COD)'
        : 'অর্ডার মোট মূল্য';

  const handlePrint = () => {
    window.print();
  };

  return (
    <div className="py-8 sm:py-16 font-bengali">
      <div className="max-w-4xl mx-auto px-4 md:px-8 space-y-8">

        {/* Hero Status Card */}
        <div className="card-luxury p-8 text-center bg-surface-white space-y-4 border-2 border-primary/20 shadow-soft-lg">
          <div className={`w-20 h-20 mx-auto rounded-full ${hero.iconBg} flex items-center justify-center shadow-sm`}>
            <HeroIcon size={44} />
          </div>

          <div className="flex flex-wrap justify-center gap-2">
            <span className="inline-block px-3 py-1 bg-primary-light text-primary text-xs font-bold rounded-full font-sans tracking-wide">
              অর্ডার নম্বর: #{order.orderNumber}
            </span>
            <span className="inline-block px-3 py-1 bg-surface-soft border border-border-muted text-main-text text-xs font-bold rounded-full font-sans">
              {hero.badge}
            </span>
          </div>

          <h1 className="text-2xl sm:text-4xl font-bold text-main-text">
            {hero.title}
          </h1>

          <p className="text-xs sm:text-sm text-main-muted max-w-md mx-auto leading-relaxed">
            {hero.description}
          </p>

          <div className="flex flex-wrap justify-center gap-3 pt-2">
            {isPendingPayment && (
              <>
                <button
                  onClick={handleRetryOnlinePayment}
                  disabled={isRetryingPayment}
                  className="btn-primary-burgundy text-xs py-2.5 px-5 flex items-center gap-1.5 cursor-pointer disabled:opacity-50"
                >
                  <CreditCard size={14} />
                  <span>{isRetryingPayment ? 'গেটওয়ে লোড হচ্ছে...' : 'এখনই পেমেন্ট সম্পন্ন করুন'}</span>
                </button>
                <button
                  onClick={fetchVerifiedOrder}
                  className="btn-secondary-outline text-xs py-2 px-5 flex items-center gap-1.5 cursor-pointer"
                >
                  <RefreshCw size={14} />
                  <span>স্ট্যাটাস রিফ্রেশ করুন</span>
                </button>
              </>
            )}

            {!isPendingPayment && !isCancelledOrFailed && (
              <button
                onClick={handlePrint}
                className="btn-secondary-outline text-xs py-2 px-5 flex items-center gap-1.5 cursor-pointer"
              >
                <Printer size={14} />
                <span>রসিদ প্রিন্ট করুন</span>
              </button>
            )}

            <Link
              href="/track-order"
              className="btn-secondary-outline text-xs py-2 px-5 flex items-center gap-1.5"
            >
              <Truck size={14} />
              <span>লাইভ ট্র্যাক পেজ</span>
            </Link>

            <Link
              href="/shop"
              className="btn-primary-burgundy text-xs py-2 px-5 flex items-center gap-1.5"
            >
              <ShoppingBag size={14} />
              <span>আরও ফুল দেখুন</span>
            </Link>
          </div>
        </div>

        {/* Live Order Tracking Timeline (Only shown for active confirmed/progressing orders) */}
        {!isPendingPayment && !isCancelledOrFailed && !isRefunded && (
          <div className="card-luxury p-6 sm:p-8 bg-surface-white space-y-6">
            <div className="flex items-center justify-between border-b border-border-subtle pb-4">
              <div className="flex items-center gap-2">
                <Sparkles size={18} className="text-primary" />
                <h2 className="text-lg font-bold text-main-text">লাইভ অর্ডার ট্র্যাকিং</h2>
              </div>
              <span className="text-xs text-accent-green font-semibold bg-accent-green-light px-2.5 py-1 rounded-full">
                ● স্ট্যাটাস: {orderStatus}
              </span>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-4 gap-4 relative">
              {trackingSteps.map((step) => {
                const Icon = step.icon;
                const isPast = step.id < currentStep;
                const isCurrent = step.id === currentStep;

                return (
                  <div
                    key={step.id}
                    className={`p-4 rounded-2xl border transition-all ${isCurrent
                      ? 'border-primary bg-primary-subtle shadow-soft ring-2 ring-primary/20'
                      : isPast
                        ? 'border-accent-green/40 bg-accent-green-light/40 text-accent-green'
                        : 'border-border-subtle bg-surface-soft opacity-60'
                      }`}
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span
                        className={`w-8 h-8 rounded-full flex items-center justify-center text-sm font-bold ${isCurrent
                          ? 'bg-primary text-white'
                          : isPast
                            ? 'bg-accent-green text-white'
                            : 'bg-surface-white border border-border-muted text-main-muted'
                          }`}
                      >
                        <Icon size={16} />
                      </span>
                      <span className="text-[10px] text-main-subtle">
                        {isPast ? 'সম্পন্ন' : isCurrent ? 'চলমান' : 'পরবর্তী'}
                      </span>
                    </div>

                    <h4 className="text-xs sm:text-sm font-bold text-main-text leading-tight">
                      {step.title}
                    </h4>
                    <p className="text-[11px] text-main-muted mt-1 leading-snug">
                      {step.subtitle}
                    </p>
                  </div>
                );
              })}
            </div>

            {/* Dedicated Florist & Helpline Box */}
            <div className="p-4 rounded-2xl bg-surface-soft border border-border-subtle flex flex-col sm:flex-row items-center justify-between gap-4 text-xs">
              <div className="flex items-center gap-3">
                <div className="w-10 h-10 rounded-full bg-primary text-white flex items-center justify-center font-bold">
                  💐
                </div>
                <div>
                  <p className="font-bold text-main-text">ফুল কিনি ফ্লোরাল স্টুডিও</p>
                  <p className="text-main-muted text-[11px]">বনানী সেন্ট্রাল ফ্লোরাল স্টুডিও, ঢাকা</p>
                </div>
              </div>

              <div className="flex items-center gap-2">
                <span className="text-main-muted">জরুরি হেল্পলাইন:</span>
                <a
                  href="tel:+8801700000000"
                  className="font-bold text-primary hover:underline font-sans"
                >
                  +8801700-000000
                </a>
              </div>
            </div>
          </div>
        )}

        {/* Invoice & Order Summary Details */}
        <div className="card-luxury p-6 sm:p-8 bg-surface-white space-y-6">
          <h2 className="text-lg font-bold text-main-text border-b border-border-subtle pb-3">
            অর্ডারের বিবরণ ও চালান
          </h2>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-6 text-xs sm:text-sm">
            {/* Recipient & Delivery Info */}
            <div className="space-y-3 p-4 rounded-2xl bg-surface-soft border border-border-subtle">
              <h4 className="font-bold text-xs text-primary">
                ডেলিভারি গন্তব্য
              </h4>
              <div className="space-y-1.5 text-main-muted">
                <p>
                  <strong className="text-main-text">প্রাপকের নাম:</strong> {order.delivery?.name}
                </p>
                <p>
                  <strong className="text-main-text">ফোন:</strong> {order.delivery?.phone}
                </p>
                <p>
                  <strong className="text-main-text">ঠিকানা:</strong> {order.delivery?.address}
                </p>
                <p>
                  <strong className="text-main-text">ডেলিভারি তারিখ:</strong>{' '}
                  {formatBengaliDate(order.delivery?.date)}
                </p>
                <p>
                  <strong className="text-main-text">পেমেন্ট মাধ্যম:</strong>{' '}
                  {paymentMethod.toUpperCase()} ({paymentStatus})
                </p>
                {order.delivery?.giftMessage && (
                  <div className="mt-2 pt-2 border-t border-border-subtle">
                    <strong className="text-primary block mb-0.5">গ্রিটিং কার্ডে লিখিত বার্তা:</strong>
                    <p className="italic text-main-text">
                      “{order.delivery.giftMessage}”
                    </p>
                  </div>
                )}
              </div>
            </div>

            {/* Items & Payment Info */}
            <div className="space-y-3 p-4 rounded-2xl bg-surface-soft border border-border-subtle">
              <h4 className="font-bold text-xs text-primary">
                নির্বাচিত ফুল ও মূল্য
              </h4>
              <div className="space-y-2">
                {order.items?.map((item, idx) => (
                  <div key={idx} className="flex justify-between items-center text-xs">
                    <span className="text-main-text">
                      {item.nameSnapshot} × {toBengaliNumber(item.quantity)}
                    </span>
                    <span className="font-semibold text-main-text">
                      {formatBengaliPrice(item.unitPrice * item.quantity)}
                    </span>
                  </div>
                ))}

                <div className="pt-2 border-t border-border-subtle space-y-1 text-xs text-main-muted">
                  <div className="flex justify-between">
                    <span>সাবটোটাল</span>
                    <span>{formatBengaliPrice(order.pricing?.subtotal || 0)}</span>
                  </div>
                  <div className="flex justify-between">
                    <span>ডেলিভারি ফি</span>
                    <span>
                      {(order.pricing?.deliveryFee || 0) === 0
                        ? 'ফ্রি'
                        : formatBengaliPrice(order.pricing.deliveryFee)}
                    </span>
                  </div>
                  {(order.pricing?.discount || 0) > 0 && (
                    <div className="flex justify-between text-accent-green">
                      <span>ডিসকাউন্ট</span>
                      <span>-{formatBengaliPrice(order.pricing.discount)}</span>
                    </div>
                  )}
                  <div className="flex justify-between text-sm font-bold text-primary pt-1 border-t border-border-subtle">
                    <span>{totalLabel}</span>
                    <span>{formatBengaliPrice(order.pricing?.total || 0)}</span>
                  </div>
                </div>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
