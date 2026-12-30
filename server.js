require('dotenv').config();
const express = require('express');
const cors = require('cors');
const crypto = require('crypto');
const path = require('path');
const admin = require('firebase-admin');
const requireAdmin = require('./middleware/requireAdmin');

const app = express();
const PORT = process.env.PORT || 3000;

// --------------------------------------------------
// 1. FIREBASE ADMIN INIT (Uses Render Env Variable)
// --------------------------------------------------
let db = null;
try {
  if (process.env.FIREBASE_SERVICE_ACCOUNT) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT);
    if (!admin.apps.length) {
      admin.initializeApp({
        credential: admin.credential.cert(serviceAccount)
      });
    }
    db = admin.firestore();
    console.log('Firestore connected');
  } else {
    console.warn('FIREBASE_SERVICE_ACCOUNT not set');
  }
} catch (err) {
  console.error('Firebase init error:', err.message);
}

// --------------------------------------------------
// 2. CAMPUS TAXONOMY (All Ghana Campuses + Public)
// --------------------------------------------------
const CAMPUSES = [
  { id: 'UG', name: 'University of Ghana (Legon)', region: 'Greater Accra', type: 'public' },
  { id: 'KNUST', name: 'KNUST (Kumasi)', region: 'Ashanti', type: 'public' },
  { id: 'UCC', name: 'University of Cape Coast (UCC)', region: 'Central', type: 'public' },
  { id: 'UENR', name: 'UENR (Sunyani)', region: 'Bono', type: 'public' },
  { id: 'UDS_TAMALE', name: 'UDS - Tamale / Nyankpala', region: 'Northern', type: 'public' },
  { id: 'SDD_UBIDS', name: 'SDD-UBIDS (Wa)', region: 'Upper West', type: 'public' },
  { id: 'PU', name: 'Pentecost University (Sowutuom)', region: 'Greater Accra', type: 'private' },
  { id: 'KAAF', name: 'KAAF University College', region: 'Central', type: 'private' },
  { id: 'WUCA', name: 'Wisconsin International University', region: 'Greater Accra', type: 'private' },
  { id: 'NTC', name: 'Nursing & Midwifery Training Colleges', region: 'Nationwide', type: 'health' },
  { id: 'ALL_GHANA', name: 'Sell on Dukes / Public Vendor', region: 'Nationwide', type: 'business' }
];

const CATEGORIES = [
  'Phones & Tablets',
  'Laptops & Electronics',
  'Fashion & Thrift',
  'Beauty & Hair',
  'Food & Snacks',
  'Books & Stationery',
  'Hostel & Room Essentials',
  'Services & Repairs'
];

// --------------------------------------------------
// 3. PAYSTACK WEBHOOK (Must come BEFORE express.json)
// --------------------------------------------------
app.post('/api/webhooks/paystack', express.raw({ type: 'application/json' }), async (req, res) => {
  try {
    const secret = process.env.PAYSTACK_SECRET_KEY || '';
    const hash = crypto
      .createHmac('sha512', secret)
      .update(req.body)
      .digest('hex');

    if (hash !== req.headers['x-paystack-signature']) {
      return res.status(401).send('Invalid signature');
    }

    const event = JSON.parse(req.body.toString('utf8'));
    if (event.event === 'charge.success' && db) {
      const ref = event.data.reference;
      const amountPaidGhs = event.data.amount / 100;

      const groupRef = db.collection('paymentGroups').doc(ref);
      await db.runTransaction(async (t) => {
        const groupSnap = await t.get(groupRef);
        if (!groupSnap.exists) return;
        const groupData = groupSnap.data();
        if (groupData.status === 'PAID') return;

        t.update(groupRef, {
          status: 'PAID',
          paidAmount: amountPaidGhs,
          paidAt: admin.firestore.FieldValue.serverTimestamp()
        });

        const orderIds = groupData.orderIds || [];
        for (const orderId of orderIds) {
          const orderRef = db.collection('orders').doc(orderId);
          t.update(orderRef, {
            status: 'PAID_ESCROW',
            updatedAt: admin.firestore.FieldValue.serverTimestamp()
          });
        }
      });
    }

    return res.sendStatus(200);
  } catch (err) {
    console.error('Webhook error:', err);
    return res.sendStatus(500);
  }
});

// --------------------------------------------------
// 4. STANDARD MIDDLEWARE & STATIC FILES
// --------------------------------------------------
app.use(cors());
app.use(express.json({ limit: '5mb' }));
app.use(express.static(path.join(__dirname, 'public')));

// --------------------------------------------------
// 5. PROTECTED ADMIN ROUTES (Outside public/)
// --------------------------------------------------
app.get('/dukes-ops', requireAdmin, (req, res) => {
  res.sendFile(path.join(__dirname, 'private_admin', 'dashboard.html'));
});

app.get('/api/admin/overview', requireAdmin, async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const [pendingSellers, payouts, orders] = await Promise.all([
      db.collection('users').where('verified', '==', false).limit(50).get(),
      db.collection('payouts').where('status', '==', 'pending').limit(50).get(),
      db.collection('orders').where('status', '==', 'PAID_ESCROW').limit(50).get()
    ]);
    res.json({
      pendingVerifications: pendingSellers.size,
      pendingPayouts: payouts.size,
      escrowOrders: orders.size
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------
// 6. CONFIG & CATALOG ROUTES
// --------------------------------------------------
app.get('/api/config', (req, res) => {
  res.json({
    paystackPublicKey: (process.env.PAYSTACK_PUBLIC_KEY || '').trim(),
    firebaseReady: !!db,
    campuses: CAMPUSES,
    categories: CATEGORIES
  });
});

app.get('/api/products', async (req, res) => {
  try {
    if (!db) return res.json({ products: [] });
    const { campus, category, q, flash } = req.query;

    let query = db.collection('products').where('status', '==', 'active');
    if (campus && campus !== 'ALL') {
      query = query.where('campus', 'in', [campus, 'ALL_GHANA']);
    }
    if (category && category !== 'ALL') {
      query = query.where('category', '==', category);
    }
    if (flash === 'true') {
      query = query.where('isFlashSale', '==', true);
    }

    const snap = await query.limit(60).get();
    let products = snap.docs.map(doc => ({ id: doc.id, ...doc.data() }));

    if (q) {
      const term = q.toLowerCase();
      products = products.filter(p =>
        (p.title || '').toLowerCase().includes(term) ||
        (p.description || '').toLowerCase().includes(term)
      );
    }

    res.json({ products });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------
// 7. MULTI-VENDOR CHECKOUT (Splits Cart by Seller)
// --------------------------------------------------
app.post('/api/orders/checkout', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const { buyerEmail, buyerPhone, buyerCampus, pickupPoint, items } = req.body;
    if (!buyerEmail || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ error: 'Email and cart items are required.' });
    }

    const bySeller = {};
    let grandSubtotal = 0;

    for (const item of items) {
      const pSnap = await db.collection('products').doc(item.productId).get();
      if (!pSnap.exists) continue;
      const product = pSnap.data();
      const qty = Math.max(1, parseInt(item.qty || 1, 10));
      const lineTotal = Number(product.price) * qty;
      grandSubtotal += lineTotal;

      const sId = product.sellerId || 'unknown';
      if (!bySeller[sId]) {
        bySeller[sId] = { sellerId: sId, sellerName: product.sellerName || 'Dukes Vendor', items: [], subtotal: 0 };
      }
      bySeller[sId].items.push({
        productId: item.productId,
        title: product.title,
        price: Number(product.price),
        qty
      });
      bySeller[sId].subtotal += lineTotal;
    }

    if (grandSubtotal <= 0) {
      return res.status(400).json({ error: 'No valid products found in cart.' });
    }

    const buyerFee = 3;
    const totalAmount = grandSubtotal + buyerFee;
    const paymentRef = 'DCS-' + Date.now() + '-' + Math.floor(Math.random() * 10000);
    const orderIds = [];

    const batch = db.batch();
    for (const sId of Object.keys(bySeller)) {
      const group = bySeller[sId];
      const orderRef = db.collection('orders').doc();
      const deliveryPin = String(Math.floor(1000 + Math.random() * 9000));
      const commission = Number((group.subtotal * 0.06).toFixed(2));

      batch.set(orderRef, {
        paymentRef,
        buyerEmail,
        buyerPhone: buyerPhone || '',
        buyerCampus: buyerCampus || 'ALL_GHANA',
        pickupPoint: pickupPoint || '',
        sellerId: sId,
        sellerName: group.sellerName,
        items: group.items,
        subtotal: group.subtotal,
        commission,
        sellerNet: Number((group.subtotal - commission).toFixed(2)),
        deliveryPin,
        status: 'PENDING_PAYMENT',
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });
      orderIds.push(orderRef.id);
    }

    batch.set(db.collection('paymentGroups').doc(paymentRef), {
      buyerEmail,
      totalAmount,
      buyerFee,
      orderIds,
      status: 'PENDING',
      createdAt: admin.firestore.FieldValue.serverTimestamp()
    });

    await batch.commit();
    res.json({ paymentRef, totalAmount, buyerFee, orderIds });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// --------------------------------------------------
// 8. CONFIRM DELIVERY WITH 4-DIGIT PIN (Escrow Release)
// --------------------------------------------------
app.post('/api/orders/confirm-delivery', async (req, res) => {
  try {
    if (!db) return res.status(500).json({ error: 'Database not ready' });
    const { orderId, deliveryPin } = req.body;
    if (!orderId || !deliveryPin) {
      return res.status(400).json({ error: 'Order ID and 4-digit PIN are required.' });
    }

    const orderRef = db.collection('orders').doc(orderId);
    const result = await db.runTransaction(async (t) => {
      const orderSnap = await t.get(orderRef);
      if (!orderSnap.exists) throw new Error('Order not found');
      const order = orderSnap.data();

      if (order.status !== 'PAID_ESCROW') {
        throw new Error('Order is not in escrow or already completed.');
      }
      if (String(order.deliveryPin) !== String(deliveryPin).trim()) {
        throw new Error('Invalid 4-digit Delivery PIN.');
      }

      t.update(orderRef, {
        status: 'COMPLETED',
        completedAt: admin.firestore.FieldValue.serverTimestamp()
      });

      const sellerRef = db.collection('users').doc(order.sellerId);
      t.set(sellerRef, {
        walletBalance: admin.firestore.FieldValue.increment(order.sellerNet)
      }, { merge: true });

      const ledgerRef = db.collection('ledgerEntries').doc();
      t.set(ledgerRef, {
        type: 'ESCROW_RELEASE',
        orderId,
        sellerId: order.sellerId,
        amount: order.sellerNet,
        commission: order.commission,
        createdAt: admin.firestore.FieldValue.serverTimestamp()
      });

      return { released: order.sellerNet };
    });

    res.json({ success: true, ...result });
  } catch (err) {
    res.status(400).json({ error: err.message });
  }
});

app.listen(PORT, () => {
  console.log(`DUKESCAMPUSSTORE running on port ${PORT}`);
});
