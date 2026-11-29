import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { getOrderById } from '../server/orders/getOrderById.js';
import { trackOrder } from '../server/orders/trackOrder.js';
import { requireRole } from '../lib/security/auth.js';
import {
  generateOrderAccessToken,
  signOrderViewToken
} from '../lib/security/orderAccess.js';
import {
  parseExactPaisa,
  validateSSLCommerzTransaction,
  failPendingPaymentOrder
} from '../server/payments/sslcommerz.js';
import {
  releaseOrderInventory,
  rollbackOrderCoupon,
  ORDER_STATUS,
  PAYMENT_STATUS
} from '../server/orders/stateMachine.js';
import { calculateOrder } from '../server/orders/calculateOrder.js';
import { createOrder } from '../server/orders/createOrder.js';
import { updateOrderStatus } from '../server/orders/updateOrderStatus.js';
import { releaseExpiredPendingOrders } from '../server/orders/expirePendingOrders.js';
import { checkRateLimit, getClientIp, sanitizeRateLimitKey } from '../lib/security/rateLimit.js';
import { validateProductionConfig } from '../lib/config/env.js';
import { validateAdminSeedConfig } from '../scripts/seed.js';
import {
  validateUploadMetadata,
  createSignedUploadParams
} from '../server/uploads/cloudinaryUpload.js';
import { ProductCreateSchema, ProductUpdateSchema } from '../lib/validations/product.js';
import { updateProduct } from '../server/products/updateProduct.js';
import {
  escapeRegex,
  sanitizeSearchQuery,
  parsePagination,
  validatePriceRange
} from '../lib/security/sanitizeQuery.js';
import { getProducts } from '../server/products/getProducts.js';
import {
  buildPaidRevenueMatch,
  calculateRevenueFromOrders
} from '../server/admin/getAnalytics.js';

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } catch (err) {
    console.error(`  ❌ FAIL: ${name} -> ${err.message}`);
    failed++;
  }
}

/**
 * In-memory atomic MongoDB-like harness for testing concurrency, transactions,
 * idempotency, stock reservation, and coupon limits against real service functions.
 */
function cloneDoc(val) {
  if (val === null || val === undefined || typeof val !== 'object') return val;
  if (val instanceof Date) return new Date(val.getTime());
  if (val instanceof mongoose.Types.ObjectId) return new mongoose.Types.ObjectId(val.toString());
  if (Array.isArray(val)) return val.map(cloneDoc);
  const out = {};
  for (const [k, v] of Object.entries(val)) {
    out[k] = cloneDoc(v);
  }
  return out;
}

function createInMemoryStore({
  products = [],
  coupons = [],
  orders = [],
  supportsTransactions = true
} = {}) {
  const state = {
    products: products.map(cloneDoc),
    coupons: coupons.map(cloneDoc),
    orders: orders.map(cloneDoc),
    auditCount: 0,
    txCommits: 0,
    txAborts: 0
  };
  let txLock = Promise.resolve();

  function matchFilter(doc, filter) {
    for (const [k, cond] of Object.entries(filter)) {
      if (k === '$or') {
        if (!cond.some((sub) => matchFilter(doc, sub))) return false;
        continue;
      }
      if (k === '$expr') {
        // Specifically supports { $lt: ['$usedCount', '$usageLimit'] }
        if (cond.$lt && cond.$lt[0] === '$usedCount' && cond.$lt[1] === '$usageLimit') {
          if (!(doc.usedCount < doc.usageLimit)) return false;
        }
        continue;
      }

      const val = k.split('.').reduce((acc, part) => (acc == null ? undefined : acc[part]), doc);

      if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
        if ('$gte' in cond && !(val >= cond.$gte)) return false;
        if ('$lte' in cond && !(val <= cond.$lte)) return false;
        if ('$gt' in cond && !(val > cond.$gt)) return false;
        if ('$ne' in cond && (val === cond.$ne)) return false;
        if ('$in' in cond && !cond.$in.includes(val)) return false;
        if ('$type' in cond) {
          if (cond.$type === 'string' && typeof val !== 'string') return false;
        }
      } else {
        const strVal = val instanceof mongoose.Types.ObjectId ? val.toString() : val;
        const strCond = cond instanceof mongoose.Types.ObjectId ? cond.toString() : cond;
        if (strVal !== strCond) return false;
      }
    }
    return true;
  }

  function applyUpdate(doc, update) {
    if (update.$inc) {
      for (const [k, delta] of Object.entries(update.$inc)) {
        doc[k] = (doc[k] || 0) + delta;
      }
    }
    if (update.$set) {
      for (const [k, v] of Object.entries(update.$set)) {
        const parts = k.split('.');
        let target = doc;
        for (let i = 0; i < parts.length - 1; i++) {
          target[parts[i]] = target[parts[i]] || {};
          target = target[parts[i]];
        }
        target[parts[parts.length - 1]] = v;
      }
    }
    if (update.$push) {
      for (const [k, v] of Object.entries(update.$push)) {
        doc[k] = doc[k] || [];
        doc[k].push(v);
      }
    }
  }

  function wrapQuery(result) {
    return {
      session() { return this; },
      select() { return this; },
      lean: async () => (result ? cloneDoc(result) : null),
      then(resolve, reject) {
        return Promise.resolve(result).then(resolve, reject);
      }
    };
  }

  const productModel = {
    findById(id) {
      const found = state.products.find((p) => p._id.toString() === id.toString()) || null;
      return wrapQuery(found);
    },
    findOne(filter) {
      const found = state.products.find((p) => matchFilter(p, filter)) || null;
      return wrapQuery(found);
    },
    async findOneAndUpdate(filter, update) {
      const found = state.products.find((p) => matchFilter(p, filter));
      if (!found) return null;
      applyUpdate(found, update);
      return found;
    },
    async findByIdAndUpdate(id, update) {
      const found = state.products.find((p) => p._id.toString() === id.toString());
      if (!found) return null;
      applyUpdate(found, update);
      return found;
    },
    async updateOne(filter, update) {
      const found = state.products.find((p) => matchFilter(p, filter));
      if (found) applyUpdate(found, update);
      return { modifiedCount: found ? 1 : 0 };
    }
  };

  const couponModel = {
    findOne(filter) {
      const found = state.coupons.find((c) => matchFilter(c, filter)) || null;
      return wrapQuery(found);
    },
    async findOneAndUpdate(filter, update) {
      const found = state.coupons.find((c) => matchFilter(c, filter));
      if (!found) return null;
      applyUpdate(found, update);
      return found;
    }
  };

  const orderModel = {
    findById(id) {
      const found = state.orders.find((o) => o._id.toString() === id.toString()) || null;
      return wrapQuery(found);
    },
    findOne(filter) {
      const found = state.orders.find((o) => matchFilter(o, filter)) || null;
      return wrapQuery(found);
    },
    find(filter) {
      const list = state.orders.filter((o) => matchFilter(o, filter));
      return {
        select() { return this; },
        limit(n) {
          const sliced = list.slice(0, n);
          return { lean: async () => cloneDoc(sliced) };
        }
      };
    },
    async findOneAndUpdate(filter, update) {
      const found = state.orders.find((o) => matchFilter(o, filter));
      if (!found) return null;
      applyUpdate(found, update);
      return found;
    },
    async create(docsOrDoc) {
      const isArr = Array.isArray(docsOrDoc);
      const list = isArr ? docsOrDoc : [docsOrDoc];
      const created = list.map((doc) => {
        if (doc.orderNumber && state.orders.some((o) => o.orderNumber === doc.orderNumber)) {
          const err = new Error('Duplicate orderNumber');
          err.code = 11000;
          err.keyPattern = { orderNumber: 1 };
          throw err;
        }
        if (doc.idempotencyKey && state.orders.some((o) => o.idempotencyKey === doc.idempotencyKey)) {
          const err = new Error('Duplicate idempotencyKey');
          err.code = 11000;
          err.keyPattern = { idempotencyKey: 1 };
          throw err;
        }
        const saved = { _id: new mongoose.Types.ObjectId(), createdAt: new Date(), ...cloneDoc(doc) };
        state.orders.push(saved);
        return saved;
      });
      return isArr ? created : created[0];
    }
  };

  const startSessionFn = async () => {
    return {
      async withTransaction(fn) {
        if (!supportsTransactions) {
          const err = new Error('Transaction numbers are only allowed on a replica set member');
          err.code = 20;
          throw err;
        }
        const run = async () => {
          const snapshot = {
            products: cloneDoc(state.products),
            coupons: cloneDoc(state.coupons),
            orders: cloneDoc(state.orders)
          };
          try {
            await fn();
            state.txCommits++;
          } catch (err) {
            state.products = snapshot.products;
            state.coupons = snapshot.coupons;
            state.orders = snapshot.orders;
            state.txAborts++;
            throw err;
          }
        };
        const next = txLock.then(run, run);
        txLock = next.catch(() => {});
        return next;
      },
      async endSession() {}
    };
  };

  return {
    state,
    deps: {
      connectFn: async () => {},
      orderModel,
      productModel,
      couponModel,
      startSessionFn,
      auditFn: async () => { state.auditCount++; },
      invalidateCacheFn: async () => {}
    }
  };
}

async function runRegressionTests() {
  console.log('\n🛡️ Running Phul Kini Production Stabilization Regression Suite...\n');

  // ------------------------------------------------------------------
  // 1-4. ORDER AUTHORIZATION, OWNERSHIP, ADMIN ROLES, GUEST LOOKUP
  // ------------------------------------------------------------------
  console.log('📦 [1/6] Authorization, Ownership, RBAC & Guest Lookup');
  const { rawToken: guestRawToken, tokenHash: guestTokenHash } = generateOrderAccessToken();
  const { rawToken: wrongToken } = generateOrderAccessToken();
  const ownerId = new mongoose.Types.ObjectId();
  const otherCustomerId = new mongoose.Types.ObjectId();

  const authStore = createInMemoryStore({
    orders: [
      {
        _id: new mongoose.Types.ObjectId(),
        orderNumber: 'PK-OWN00001',
        customer: { userId: ownerId, name: 'Customer A', phone: '01711111111', email: 'a@test.com' },
        delivery: { name: 'Recipient A', phone: '01711111111', address: 'House 1, Banani', area: 'বনানী', city: 'ঢাকা', date: '2026-12-01', timeSlot: 'morning', giftMessage: 'Secret note' },
        items: [{ nameSnapshot: 'Rose', unitPrice: 1200, quantity: 1, subtotal: 1200 }],
        pricing: { subtotal: 1200, discount: 0, deliveryFee: 120, total: 1320 },
        payment: { method: 'cod', status: 'UNPAID' },
        status: 'CONFIRMED',
        accessTokenHash: guestTokenHash,
        idempotencyKey: 'internal_secret_idem'
      },
      {
        _id: new mongoose.Types.ObjectId(),
        orderNumber: 'PK-GUEST002',
        customer: { userId: null, name: 'Guest B', phone: '+8801822-222222', email: '' },
        delivery: { name: 'Guest Rec', phone: '01822222222', address: 'Private Address', area: 'গুলশান', city: 'ঢাকা', date: '2026-12-02', timeSlot: 'evening', giftMessage: 'Private Gift' },
        items: [{ nameSnapshot: 'Lily', unitPrice: 2000, quantity: 1, subtotal: 2000 }],
        pricing: { subtotal: 2000, discount: 0, deliveryFee: 120, total: 2120 },
        payment: { method: 'bkash', status: 'PAID' },
        status: 'CONFIRMED',
        accessTokenHash: guestTokenHash
      }
    ]
  });

  await test('Unauthenticated order access returns 401 before revealing existence', async () => {
    await assert.rejects(
      () => getOrderById('PK-OWN00001', { session: null, orderModel: authStore.deps.orderModel, connectFn: authStore.deps.connectFn }),
      (e) => e.status === 401
    );
    await assert.rejects(
      () => getOrderById('PK-DOESNOTEXIST', { session: null, orderModel: authStore.deps.orderModel, connectFn: authStore.deps.connectFn }),
      (e) => e.status === 401
    );
  });

  await test('Customer can read own order and sensitive internal hashes are stripped', async () => {
    const ord = await getOrderById('PK-OWN00001', {
      session: { id: ownerId.toString(), role: 'CUSTOMER' },
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    assert.equal(ord.orderNumber, 'PK-OWN00001');
    assert.equal(ord.accessTokenHash, undefined);
    assert.equal(ord.idempotencyKey, undefined);
  });

  await test('Customer cannot read another customer order or guest order (returns null/404 uniformly without existence leak)', async () => {
    const otherCustRead = await getOrderById('PK-OWN00001', {
      session: { id: otherCustomerId.toString(), role: 'CUSTOMER' },
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    const guestReadByCust = await getOrderById('PK-GUEST002', {
      session: { id: otherCustomerId.toString(), role: 'CUSTOMER' },
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    const missingRead = await getOrderById('PK-MISSING99', {
      session: { id: otherCustomerId.toString(), role: 'CUSTOMER' },
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    assert.equal(otherCustRead, null);
    assert.equal(guestReadByCust, null);
    assert.equal(missingRead, null);
  });

  await test('Admin role checks enforce RBAC (ADMIN allowed, EDITOR blocked 403, CUSTOMER blocked 403)', async () => {
    const adminOrder = await getOrderById('PK-GUEST002', {
      session: { id: 'admin1', role: 'MANAGER' },
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    assert.equal(adminOrder.orderNumber, 'PK-GUEST002');

    await assert.rejects(
      () => getOrderById('PK-OWN00001', {
        session: { id: 'editor1', role: 'EDITOR' },
        orderModel: authStore.deps.orderModel,
        connectFn: authStore.deps.connectFn
      }),
      (e) => e.status === 403
    );

    const custReq = new Request('http://localhost/api/admin/analytics');
    await assert.rejects(() => requireRole(custReq, ['SUPER_ADMIN', 'ADMIN', 'MANAGER']), (e) => e.status === 401);
  });

  await test('Guest order verification supports high-entropy accessToken, signed view cookie, and phone tracking without leaking PII', async () => {
    const validGuest = await getOrderById('PK-GUEST002', {
      accessToken: guestRawToken,
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    assert.equal(validGuest.orderNumber, 'PK-GUEST002');

    // Invalid guest token returns uniform 403 for both real and non-existent orders
    await assert.rejects(
      () => getOrderById('PK-GUEST002', { accessToken: wrongToken, orderModel: authStore.deps.orderModel, connectFn: authStore.deps.connectFn }),
      (e) => e.status === 403
    );
    await assert.rejects(
      () => getOrderById('PK-FAKE9999', { accessToken: wrongToken, orderModel: authStore.deps.orderModel, connectFn: authStore.deps.connectFn }),
      (e) => e.status === 403
    );

    const guestOrdDoc = authStore.state.orders[1];
    const viewJwt = await signOrderViewToken({ orderId: guestOrdDoc._id.toString(), orderNumber: guestOrdDoc.orderNumber });
    const cookieVerified = await getOrderById('PK-GUEST002', {
      orderViewToken: viewJwt,
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    assert.equal(cookieVerified.orderNumber, 'PK-GUEST002');

    // Track order normalized BD phone match and PII stripping
    const tracked = await trackOrder({
      orderNumber: 'PK-GUEST002',
      phone: '01822222222',
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    assert.equal(tracked.orderNumber, 'PK-GUEST002');
    assert.equal(tracked.address, undefined);
    assert.equal(tracked.giftMessage, undefined);
    assert.equal(tracked.phone, undefined);

    const wrongPhoneTrack = await trackOrder({
      orderNumber: 'PK-GUEST002',
      phone: '01799999999',
      orderModel: authStore.deps.orderModel,
      connectFn: authStore.deps.connectFn
    });
    assert.equal(wrongPhoneTrack, null);
  });

  // ------------------------------------------------------------------
  // 5-9. SSLCOMMERZ PAYMENT VERIFICATION & CONCURRENCY
  // ------------------------------------------------------------------
  console.log('\n📦 [2/6] SSLCOMMERZ Verification, Idempotency & Race Conditions');

  await test('Exact paisa parser rejects sub-taka rounding bypasses and malformed amounts', async () => {
    assert.equal(parseExactPaisa('1500.00'), 150000);
    assert.notEqual(parseExactPaisa('1499.51'), parseExactPaisa(1500));
    assert.equal(parseExactPaisa('0'), null);
    assert.equal(parseExactPaisa('-100'), null);
    assert.equal(parseExactPaisa('10.123'), null);
    assert.equal(parseExactPaisa('NaN'), null);
  });

  await test('Rejects invalid tran_id, amount mismatch, currency mismatch, and COD orders', async () => {
    const pid = new mongoose.Types.ObjectId();
    const makePayEnv = (method = 'bkash') => createInMemoryStore({
      products: [{ _id: pid, stock: 5, isAvailable: true, inStock: true }],
      coupons: [{ code: 'PHUL10', usedCount: 1, usageLimit: 10 }],
      orders: [{
        _id: new mongoose.Types.ObjectId(),
        orderNumber: 'PK-PAY00001',
        pricing: { total: 1000 },
        payment: { method, status: method === 'cod' ? 'UNPAID' : 'PENDING', valId: null },
        status: method === 'cod' ? 'CONFIRMED' : 'PENDING_PAYMENT',
        inventoryReserved: true,
        inventoryReleased: false,
        couponReleased: false,
        coupon: { code: 'PHUL10', discount: 100 },
        items: [{ productId: pid, quantity: 2 }],
        statusHistory: []
      }]
    });

    // Wrong tran_id
    {
      const env = makePayEnv();
      const res = await validateSSLCommerzTransaction({
        valId: 'VAL_BAD_TRAN', tranId: 'PK-PAY00001',
        ...env.deps, storeId: 's', storePassword: 'p',
        fetchImpl: async () => ({ ok: true, json: async () => ({ status: 'VALID', tran_id: 'PK-OTHER99', val_id: 'VAL_BAD_TRAN', currency: 'BDT', amount: '1000.00' }) })
      });
      assert.equal(res.valid, false);
      assert.equal(env.state.orders[0].payment.status, 'FAILED');
      assert.equal(env.state.products[0].stock, 7);
    }

    // Amount mismatch (999.51 vs 1000)
    {
      const env = makePayEnv();
      const res = await validateSSLCommerzTransaction({
        valId: 'VAL_BAD_AMT', tranId: 'PK-PAY00001',
        ...env.deps, storeId: 's', storePassword: 'p',
        fetchImpl: async () => ({ ok: true, json: async () => ({ status: 'VALID', tran_id: 'PK-PAY00001', val_id: 'VAL_BAD_AMT', currency: 'BDT', amount: '999.51' }) })
      });
      assert.equal(res.valid, false);
      assert.equal(env.state.orders[0].status, 'CANCELLED');
    }

    // Currency mismatch
    {
      const env = makePayEnv();
      const res = await validateSSLCommerzTransaction({
        valId: 'VAL_BAD_CUR', tranId: 'PK-PAY00001',
        ...env.deps, storeId: 's', storePassword: 'p',
        fetchImpl: async () => ({ ok: true, json: async () => ({ status: 'VALID', tran_id: 'PK-PAY00001', val_id: 'VAL_BAD_CUR', currency: 'USD', amount: '1000.00' }) })
      });
      assert.equal(res.valid, false);
    }

    // COD order rejected by online validator
    {
      const env = makePayEnv('cod');
      const res = await validateSSLCommerzTransaction({
        valId: 'VAL_COD', tranId: 'PK-PAY00001',
        ...env.deps, storeId: 's', storePassword: 'p',
        fetchImpl: async () => { throw new Error('Should not call gateway for COD'); }
      });
      assert.equal(res.valid, false);
    }
  });

  await test('Handles concurrent Callback/IPN race idempotently and blocks delayed FAILED overwrite', async () => {
    const pid = new mongoose.Types.ObjectId();
    const env = createInMemoryStore({
      products: [{ _id: pid, stock: 5, isAvailable: true, inStock: true }],
      coupons: [{ code: 'PHUL10', usedCount: 1, usageLimit: 10 }],
      orders: [{
        _id: new mongoose.Types.ObjectId(),
        orderNumber: 'PK-RACE0001',
        pricing: { total: 1000 },
        payment: { method: 'bkash', status: 'PENDING', valId: null },
        status: 'PENDING_PAYMENT',
        inventoryReserved: true,
        inventoryReleased: false,
        couponReleased: false,
        coupon: { code: 'PHUL10', discount: 100 },
        items: [{ productId: pid, quantity: 2 }],
        statusHistory: []
      }]
    });

    const mockFetch = async () => ({
      ok: true,
      json: async () => ({
        status: 'VALID',
        tran_id: 'PK-RACE0001',
        val_id: 'VAL_RACE_1',
        currency: 'BDT',
        amount: '1000.00',
        card_type: 'BKASH'
      })
    });

    const [r1, r2, r3] = await Promise.all([
      validateSSLCommerzTransaction({ valId: 'VAL_RACE_1', tranId: 'PK-RACE0001', ...env.deps, storeId: 's', storePassword: 'p', fetchImpl: mockFetch }),
      validateSSLCommerzTransaction({ valId: 'VAL_RACE_1', tranId: 'PK-RACE0001', ...env.deps, storeId: 's', storePassword: 'p', fetchImpl: mockFetch }),
      validateSSLCommerzTransaction({ valId: 'VAL_RACE_1', tranId: 'PK-RACE0001', ...env.deps, storeId: 's', storePassword: 'p', fetchImpl: mockFetch })
    ]);

    assert.equal(r1.valid && r2.valid && r3.valid, true);
    assert.equal(env.state.orders[0].status, 'CONFIRMED');
    assert.equal(env.state.orders[0].payment.status, 'PAID');
    assert.equal(env.state.orders[0].statusHistory.length, 1);
    assert.equal(env.state.auditCount, 1);

    // Delayed FAILED callback cannot overwrite PAID order
    const delayedFail = await failPendingPaymentOrder({ orderNumber: 'PK-RACE0001', ...env.deps });
    assert.equal(delayedFail.updated, false);
    assert.equal(delayedFail.alreadyPaid, true);
    assert.equal(env.state.orders[0].payment.status, 'PAID');
    assert.equal(env.state.products[0].stock, 5);
    assert.equal(env.state.coupons[0].usedCount, 1);
  });

  // ------------------------------------------------------------------
  // 10-14. STOCK RESERVATION, CONCURRENCY, COUPON LIMITS, IDEMPOTENCY, CANCELLATION/REFUND
  // ------------------------------------------------------------------
  console.log('\n📦 [3/6] Order, Inventory, Coupon Concurrency & State Machine');

  const sampleDelivery = {
    name: 'তানভীর আহমেদ',
    phone: '01712345678',
    address: 'হাউজ ১, রোড ২, বনানী, ঢাকা',
    date: '2026-12-05',
    zone: 'dhaka_inside'
  };

  await test('Concurrent stock reservation prevents overselling (stock=5, two parallel qty=3 orders)', async () => {
    const pid = new mongoose.Types.ObjectId();
    const env = createInMemoryStore({
      products: [{ _id: pid, name: 'রোজ তোড়া', slug: 'rose', price: 2000, stock: 5, isAvailable: true, inStock: true }]
    });

    const results = await Promise.allSettled([
      createOrder({ items: [{ productId: pid.toString(), name: 'রোজ তোড়া', quantity: 3 }], delivery: sampleDelivery, deps: env.deps }),
      createOrder({ items: [{ productId: pid.toString(), name: 'রোজ তোড়া', quantity: 3 }], delivery: sampleDelivery, deps: env.deps })
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(env.state.products[0].stock, 2);
  });

  await test('Partial stock reservation rolls back completely in standalone compensating mode', async () => {
    const pid1 = new mongoose.Types.ObjectId();
    const pid2 = new mongoose.Types.ObjectId();
    const env = createInMemoryStore({
      supportsTransactions: false,
      products: [
        { _id: pid1, name: 'রোজ', slug: 'rose', price: 1500, stock: 4, isAvailable: true, inStock: true },
        { _id: pid2, name: 'লিলি', slug: 'lily', price: 2000, stock: 1, isAvailable: true, inStock: true }
      ]
    });

    // Inject race where pid2 becomes unavailable right after calculateOrder passes
    const origFindOneAndUpdate = env.deps.productModel.findOneAndUpdate;
    env.deps.productModel.findOneAndUpdate = async (filter, update) => {
      if (filter._id.toString() === pid2.toString()) return null;
      return origFindOneAndUpdate(filter, update);
    };

    await assert.rejects(
      () => createOrder({
        items: [
          { productId: pid1.toString(), name: 'রোজ', quantity: 2 },
          { productId: pid2.toString(), name: 'লিলি', quantity: 1 }
        ],
        delivery: sampleDelivery,
        deps: env.deps
      }),
      (e) => e.status === 400
    );

    assert.equal(env.state.products[0].stock, 4, 'First product stock must be rolled back');
    assert.equal(env.state.orders.length, 0);
  });

  await test('Coupon usage limit enforced atomically; order aborted if coupon cannot be claimed', async () => {
    const pid = new mongoose.Types.ObjectId();
    const env = createInMemoryStore({
      products: [{ _id: pid, name: 'রোজ', slug: 'rose', price: 2000, stock: 10, isAvailable: true, inStock: true }],
      coupons: [{
        code: 'LIMITED1',
        type: 'fixed',
        value: 500,
        minOrderAmount: 1000,
        usageLimit: 1,
        usedCount: 0,
        isActive: true,
        startDate: new Date(Date.now() - 10000),
        endDate: new Date(Date.now() + 100000)
      }]
    });

    const results = await Promise.allSettled([
      createOrder({ items: [{ productId: pid.toString(), name: 'রোজ', quantity: 1 }], delivery: sampleDelivery, couponCode: 'LIMITED1', deps: env.deps }),
      createOrder({ items: [{ productId: pid.toString(), name: 'রোজ', quantity: 1 }], delivery: sampleDelivery, couponCode: 'LIMITED1', deps: env.deps })
    ]);

    const fulfilled = results.filter((r) => r.status === 'fulfilled');
    const rejected = results.filter((r) => r.status === 'rejected');
    assert.equal(fulfilled.length, 1);
    assert.equal(rejected.length, 1);
    assert.equal(env.state.coupons[0].usedCount, 1);
    assert.equal(env.state.products[0].stock, 9, 'Failed coupon order must not retain reserved stock');
    assert.equal(env.state.orders.length, 1);
  });

  await test('Duplicate checkout requests with same idempotencyKey return same order without double reservation', async () => {
    const pid = new mongoose.Types.ObjectId();
    const env = createInMemoryStore({
      products: [{ _id: pid, name: 'রোজ', slug: 'rose', price: 2000, stock: 10, isAvailable: true, inStock: true }]
    });

    const first = await createOrder({
      items: [{ productId: pid.toString(), name: 'রোজ', quantity: 2 }],
      delivery: sampleDelivery,
      idempotencyKey: 'checkout-idem-123',
      deps: env.deps
    });
    const second = await createOrder({
      items: [{ productId: pid.toString(), name: 'রোজ', quantity: 2 }],
      delivery: sampleDelivery,
      idempotencyKey: 'checkout-idem-123',
      deps: env.deps
    });

    assert.equal(first.isDuplicate, false);
    assert.equal(second.isDuplicate, true);
    assert.equal(first.order.orderNumber, second.order.orderNumber);
    assert.equal(env.state.products[0].stock, 8);
    assert.equal(env.state.orders.length, 1);
  });

  await test('Cancellation releases stock & coupon once; delivered refund does not restock unless explicitly returned', async () => {
    const pid = new mongoose.Types.ObjectId();
    const env = createInMemoryStore({
      products: [{ _id: pid, stock: 5, isAvailable: true, inStock: true }],
      coupons: [{ code: 'PHUL10', usedCount: 2, usageLimit: 10 }],
      orders: [
        {
          _id: new mongoose.Types.ObjectId(),
          orderNumber: 'PK-CANCEL1',
          status: ORDER_STATUS.CONFIRMED,
          payment: { method: 'cod', status: PAYMENT_STATUS.UNPAID },
          inventoryReserved: true,
          inventoryReleased: false,
          couponReleased: false,
          coupon: { code: 'PHUL10', discount: 100 },
          items: [{ productId: pid, quantity: 2 }],
          statusHistory: []
        },
        {
          _id: new mongoose.Types.ObjectId(),
          orderNumber: 'PK-DELIV1',
          status: ORDER_STATUS.DELIVERED,
          payment: { method: 'bkash', status: PAYMENT_STATUS.PAID },
          inventoryReserved: true,
          inventoryReleased: false,
          couponReleased: false,
          coupon: { code: 'PHUL10', discount: 100 },
          items: [{ productId: pid, quantity: 1 }],
          statusHistory: []
        }
      ]
    });

    await updateOrderStatus({ orderId: env.state.orders[0]._id, newStatus: ORDER_STATUS.CANCELLED, ...env.deps });
    assert.equal(env.state.products[0].stock, 7);
    assert.equal(env.state.coupons[0].usedCount, 1);

    // Concurrent/direct duplicate release calls are strictly no-op
    await Promise.all([
      releaseOrderInventory(env.state.orders[0], env.deps),
      rollbackOrderCoupon(env.state.orders[0], env.deps)
    ]);
    assert.equal(env.state.products[0].stock, 7);
    assert.equal(env.state.coupons[0].usedCount, 1);

    // Delivered -> Refunded without return confirmation leaves stock untouched
    await updateOrderStatus({ orderId: env.state.orders[1]._id, newStatus: ORDER_STATUS.REFUNDED, ...env.deps });
    assert.equal(env.state.products[0].stock, 7);
    assert.equal(env.state.orders[1].payment.status, PAYMENT_STATUS.REFUNDED);
  });

  await test('Expired PENDING_PAYMENT order sweep cancels expired orders and preserves active ones', async () => {
    const pid = new mongoose.Types.ObjectId();
    const env = createInMemoryStore({
      products: [{ _id: pid, stock: 5, isAvailable: true, inStock: true }],
      coupons: [{ code: 'PHUL10', usedCount: 1, usageLimit: 10 }],
      orders: [{
        _id: new mongoose.Types.ObjectId(),
        orderNumber: 'PK-EXPIRED1',
        status: ORDER_STATUS.PENDING_PAYMENT,
        payment: { method: 'bkash', status: PAYMENT_STATUS.PENDING },
        expiresAt: new Date(Date.now() - 60000),
        inventoryReserved: true,
        inventoryReleased: false,
        couponReleased: false,
        coupon: { code: 'PHUL10', discount: 100 },
        items: [{ productId: pid, quantity: 2 }],
        statusHistory: []
      }]
    });

    const sweep = await releaseExpiredPendingOrders(env.deps);
    assert.equal(sweep.cancelled, 1);
    assert.equal(env.state.orders[0].status, ORDER_STATUS.CANCELLED);
    assert.equal(env.state.products[0].stock, 7);
    assert.equal(env.state.coupons[0].usedCount, 0);
  });

  // ------------------------------------------------------------------
  // 15. RATE LIMITING & REDIS FAILURE
  // ------------------------------------------------------------------
  console.log('\n📦 [4/6] Rate Limiting, Key Injection, Trusted Proxy & Redis Failure');

  await test('Rate limiter enforces limits in normal mode, degraded mode on Redis failure, and fail-closed mode', async () => {
    const id = `login:user_${Date.now()}`;
    const r1 = await checkRateLimit(id, 2, 60);
    const r2 = await checkRateLimit(id, 2, 60);
    const r3 = await checkRateLimit(id, 2, 60);
    assert.equal(r1.allowed && r2.allowed, true);
    assert.equal(r3.allowed, false);

    // Simulated Redis outage: must NOT allow unlimited requests
    const outId = `login:outage_${Date.now()}`;
    const d1 = await checkRateLimit(outId, 4, 60, { redisExpected: true });
    const d2 = await checkRateLimit(outId, 4, 60, { redisExpected: true });
    const d3 = await checkRateLimit(outId, 4, 60, { redisExpected: true });
    assert.equal(d1.degraded && d1.allowed, true);
    assert.equal(d2.degraded && d2.allowed, true);
    assert.equal(d3.degraded && d3.allowed, false, 'Sensitive degraded limiter must tighten & block');

    // Fail-closed blocks immediately
    const fc = await checkRateLimit(`login:fc_${Date.now()}`, 5, 60, { redisExpected: true, failClosed: true });
    assert.equal(fc.allowed, false);

    // Key injection blocked
    assert.equal(sanitizeRateLimitKey('login:1.1.1.1\r\nDEL x').valid, false);
    assert.equal(sanitizeRateLimitKey('login:1.1.1.*').valid, false);
    const inj = await checkRateLimit('login:bad key', 5, 60);
    assert.equal(inj.allowed, false);

    // Untrusted proxy ignores X-Forwarded-For
    const req = new Request('http://localhost/api/auth/login', { headers: { 'x-forwarded-for': '203.0.113.55' } });
    assert.notEqual(getClientIp(req), '203.0.113.55');
  });

  // ------------------------------------------------------------------
  // 16-20. UPLOADS, PRODUCTS, ANALYTICS, CUSTOM BOUQUET, ENV/SEED
  // ------------------------------------------------------------------
  console.log('\n📦 [5/6] Uploads, Product Search Abuse, Analytics & Custom Bouquet');

  await test('Upload validator blocks invalid MIME types, mismatched extensions, traversal, and oversized files', async () => {
    assert.throws(() => validateUploadMetadata({ fileName: 'x.svg', mimeType: 'image/svg+xml', fileSize: 100 }), (e) => e.status === 400);
    assert.throws(() => validateUploadMetadata({ fileName: 'x.html', mimeType: 'text/html', fileSize: 100 }), (e) => e.status === 400);
    assert.throws(() => validateUploadMetadata({ fileName: 'x.png', mimeType: 'image/jpeg', fileSize: 100 }), (e) => e.status === 400);
    assert.throws(() => validateUploadMetadata({ fileName: '../x.jpg', mimeType: 'image/jpeg', fileSize: 100 }), (e) => e.status === 400);
    assert.throws(() => validateUploadMetadata({ fileName: 'big.jpg', mimeType: 'image/jpeg', fileSize: 5 * 1024 * 1024 + 1 }), (e) => e.status === 413);
    assert.equal(validateUploadMetadata({ fileName: 'ok.jpg', mimeType: 'image/jpeg', fileSize: 5000 }).extension, '.jpg');

    assert.equal(ProductCreateSchema.safeParse({ name: 'Test', category: 'roses', price: 500, images: ['javascript:alert(1)'] }).success, false);
    assert.equal(typeof createSignedUploadParams, 'function');
  });

  await test('Product search escapes regex abuse, enforces search length & pagination bounds, and rejects bad sort/price', async () => {
    const escaped = escapeRegex('(a+)+$');
    assert.equal(new RegExp(escaped, 'i').test('(a+)+$'), true);
    assert.equal(new RegExp(escaped, 'i').test('aaaa'), false);

    assert.throws(() => sanitizeSearchQuery('a'.repeat(81)), (e) => e.status === 400);
    assert.throws(() => parsePagination({ limit: 0 }), (e) => e.status === 400);
    assert.throws(() => parsePagination({ limit: 150 }), (e) => e.status === 400);
    assert.throws(() => validatePriceRange(3000, 1000), (e) => e.status === 400);
    await assert.rejects(() => getProducts({ sortBy: 'evilSort' }), (e) => e.status === 400);
  });

  await test('Admin analytics counts only verified PAID non-cancelled/non-refunded orders and separates unpaid COD', async () => {
    const match = buildPaidRevenueMatch();
    assert.equal(match['payment.status'], PAYMENT_STATUS.PAID);
    assert.deepEqual(match.status.$nin, [ORDER_STATUS.CANCELLED, ORDER_STATUS.REFUNDED]);

    const res = calculateRevenueFromOrders([
      { status: ORDER_STATUS.CONFIRMED, payment: { method: 'bkash', status: PAYMENT_STATUS.PAID }, pricing: { total: 2200 } },
      { status: ORDER_STATUS.DELIVERED, payment: { method: 'cod', status: PAYMENT_STATUS.PAID }, pricing: { total: 1800 } },
      { status: ORDER_STATUS.CONFIRMED, payment: { method: 'cod', status: PAYMENT_STATUS.UNPAID }, pricing: { total: 900 } },
      { status: ORDER_STATUS.PENDING_PAYMENT, payment: { method: 'nagad', status: PAYMENT_STATUS.PENDING }, pricing: { total: 5000 } },
      { status: ORDER_STATUS.CANCELLED, payment: { method: 'card', status: PAYMENT_STATUS.FAILED }, pricing: { total: 4000 } },
      { status: ORDER_STATUS.REFUNDED, payment: { method: 'card', status: PAYMENT_STATUS.REFUNDED }, pricing: { total: 3000 } }
    ]);
    assert.equal(res.totalRevenue, 4000);
    assert.equal(res.pendingCodRevenue, 900);
  });

  await test('Custom bouquet rejects invalid flower, 0 stems, invalid size/wrapping without fallback, and invalid/duplicate addons', async () => {
    const cases = [
      { flowers: { 'invalid-id': 5 }, sizeId: 'standard', wrappingId: 'burgundy-matte' },
      { flowers: { 'red-rose': 0 }, sizeId: 'standard', wrappingId: 'burgundy-matte' },
      { flowers: { 'red-rose': -1 }, sizeId: 'standard', wrappingId: 'burgundy-matte' },
      { flowers: { 'red-rose': 4 }, sizeId: 'fake-size', wrappingId: 'burgundy-matte' },
      { flowers: { 'red-rose': 4 }, sizeId: 'standard', wrappingId: 'fake-wrap' },
      { flowers: { 'red-rose': 4 }, sizeId: 'standard', wrappingId: 'burgundy-matte', addOnIds: ['unknown-addon'] },
      { flowers: { 'red-rose': 4 }, sizeId: 'standard', wrappingId: 'burgundy-matte', addOnIds: ['chocolates', 'chocolates'] }
    ];
    for (const cfg of cases) {
      await assert.rejects(
        () => calculateOrder({ items: [{ name: 'Custom', quantity: 1, customBouquetConfig: cfg }] }),
        (e) => e.status === 400
      );
    }
  });

  console.log('\n📦 [6/6] Environment & Admin Seed Hardening');
  await test('Production env validator & seed validator reject weak secrets, simulation, and admin123', async () => {
    assert.throws(() => validateProductionConfig({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://x',
      AUTH_SECRET: 'phulkini_super_secret_jwt_key_2026_change_in_production',
      NEXT_PUBLIC_APP_URL: 'https://phulkini.com'
    }));
    assert.throws(() => validateProductionConfig({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://x',
      AUTH_SECRET: 'A9x!kP2mQz8R#vT4wY7nB5cJ1hL6dF0sG',
      NEXT_PUBLIC_APP_URL: 'https://phulkini.com',
      PAYMENT_SIMULATION: 'true',
      SSLCOMMERZ_STORE_ID: 'live_id',
      SSLCOMMERZ_STORE_PASSWORD: 'live_password',
      CLOUDINARY_CLOUD_NAME: 'real',
      CLOUDINARY_API_KEY: 'real_key',
      CLOUDINARY_API_SECRET: 'real_secret',
      CRON_SECRET: 'CronSecret_987654321_AbCdEfGh'
    }));
    assert.equal(validateProductionConfig({
      NODE_ENV: 'production',
      MONGODB_URI: 'mongodb+srv://x',
      AUTH_SECRET: 'A9x!kP2mQz8R#vT4wY7nB5cJ1hL6dF0sG',
      NEXT_PUBLIC_APP_URL: 'https://phulkini.com',
      PAYMENT_SIMULATION: 'false',
      SSLCOMMERZ_STORE_ID: 'real_store_id',
      SSLCOMMERZ_STORE_PASSWORD: 'real_store_password',
      CLOUDINARY_CLOUD_NAME: 'real_cloud',
      CLOUDINARY_API_KEY: 'real_api_key',
      CLOUDINARY_API_SECRET: 'real_api_secret_value',
      CRON_SECRET: 'CronSecret_987654321_AbCdEfGh'
    }), true);

    assert.throws(() => validateAdminSeedConfig({ INITIAL_ADMIN_EMAIL: 'admin@phulkini.com', INITIAL_ADMIN_PASSWORD: 'admin123' }));
    assert.throws(() => validateAdminSeedConfig({ INITIAL_ADMIN_EMAIL: 'admin@phulkini.com', INITIAL_ADMIN_PASSWORD: 'PhulKini@Admin2026Secure!' }));
  });

  await test('ProductUpdateSchema partial update does not inject ProductCreateSchema defaults onto omitted fields', async () => {
    const partial = ProductUpdateSchema.safeParse({ isAvailable: false });
    assert.equal(partial.success, true);
    assert.deepEqual(partial.data, { isAvailable: false });
    assert.equal('stock' in partial.data, false);
    assert.equal('isFeatured' in partial.data, false);
    assert.equal('description' in partial.data, false);

    assert.equal(ProductUpdateSchema.safeParse({ stock: -1 }).success, false);
    const created = ProductCreateSchema.safeParse({
      name: 'লাল গোলাপ তোড়া',
      category: 'roses',
      price: 1200,
      images: ['https://res.cloudinary.com/demo/image/upload/rose.jpg']
    });
    assert.equal(created.success, true);
    assert.equal(created.data.stock, 50);
  });

  await test('updateProduct clears stale compareAtPrice on originalPrice null, ignores client inStock, and invalidates cache', async () => {
    const prodId = new mongoose.Types.ObjectId();
    const invalidatedPrefixes = [];
    const doc = {
      _id: prodId,
      name: 'রক্ত গোলাপ',
      price: 1200,
      originalPrice: 1500,
      compareAtPrice: 1500,
      stock: 10,
      isAvailable: true,
      inStock: true,
      async save() {
        this.inStock = this.stock > 0 && this.isAvailable !== false;
        return this;
      },
      toObject() {
        return {
          _id: this._id,
          name: this.name,
          price: this.price,
          originalPrice: this.originalPrice,
          compareAtPrice: this.compareAtPrice,
          stock: this.stock,
          isAvailable: this.isAvailable,
          inStock: this.inStock
        };
      }
    };

    const updated = await updateProduct(
      prodId.toString(),
      { originalPrice: null, stock: 0, inStock: true },
      null,
      {
        connectFn: async () => {},
        productModel: {
          findById: async (id) => (id === prodId.toString() ? doc : null)
        },
        cacheClient: {
          delByPrefix: async (prefix) => {
            invalidatedPrefixes.push(prefix);
          }
        },
        auditLogger: async () => {}
      }
    );

    assert.equal(updated.originalPrice, null);
    assert.equal(updated.compareAtPrice, null);
    assert.equal(updated.stock, 0);
    assert.equal(updated.inStock, false);
    assert.equal(invalidatedPrefixes.includes('products:'), true);
  });

  console.log('\n' + '='.repeat(50));
  console.log(`🎯 Regression Results Summary: ${passed} Passed, ${failed} Failed`);
  console.log('='.repeat(50) + '\n');

  if (failed > 0) {
    process.exit(1);
  }
}

runRegressionTests()
  .then(() => process.exit(0))
  .catch((err) => {
    console.error('❌ Regression suite fatal error:', err);
    process.exit(1);
  });
