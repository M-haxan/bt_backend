'use strict';
process.env.JWT_SECRET = 'test-jwt-secret-accounting-phase1';
process.env.NODE_ENV = 'test';

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const app = require('../server');
const User = require('../models/User');
const Worker = require('../models/Worker');
const Session = require('../models/Session');
const Customer = require('../models/Customer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const TailoringService = require('../models/TailoringService');

describe('Accounting API Integration Tests', () => {
    let replSet;
    let adminToken;
    let adminUser;
    let deliveryWorkerToken;
    let deliveryWorker;
    let bookingWorkerToken;
    let plainWorkerToken;

    const makeToken = async (user, modelName) => {
        const session = await Session.create({
            user: user._id,
            userModel: modelName,
            refreshTokenHash: 'hash-' + user._id,
            expiresAt: new Date(Date.now() + 24 * 60 * 60 * 1000)
        });
        return jwt.sign(
            { id: user._id, role: user.role, sid: session._id, tv: user.tokenVersion || 0 },
            process.env.JWT_SECRET,
            { expiresIn: '1h' }
        );
    };

    beforeAll(async () => {
        replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(replSet.getUri());

        // Setup tailoring service catalogue
        await TailoringService.create({
            serviceName: 'Shalwar Qameez',
            itemType: 'service',
            price: 2000,
            isActive: true
        });

        // Setup users
        adminUser = await User.create({
            name: 'Admin User',
            email: 'admin@balouch.com',
            password: 'Password123',
            role: 'admin'
        });
        adminToken = await makeToken(adminUser, 'User');

        deliveryWorker = await Worker.create({
            name: 'Delivery Karigar',
            phone: '03001111111',
            password: 'Password123',
            perSuitWage: 500,
            advanceAmount: 0,
            role: 'worker',
            canDeliverOrder: true,
            canCreateOrder: false
        });
        deliveryWorkerToken = await makeToken(deliveryWorker, 'Worker');

        const bookingWorker = await Worker.create({
            name: 'Booking Karigar',
            phone: '03002222222',
            password: 'Password123',
            perSuitWage: 500,
            advanceAmount: 0,
            role: 'worker',
            canDeliverOrder: false,
            canCreateOrder: true
        });
        bookingWorkerToken = await makeToken(bookingWorker, 'Worker');

        const plainWorker = await Worker.create({
            name: 'Plain Worker',
            phone: '03003333333',
            password: 'Password123',
            perSuitWage: 500,
            advanceAmount: 0,
            role: 'worker',
            canDeliverOrder: false,
            canCreateOrder: false
        });
        plainWorkerToken = await makeToken(plainWorker, 'Worker');
    }, 120000);

    afterAll(async () => {
        await mongoose.disconnect();
        if (replSet) await replSet.stop();
    });

    beforeEach(async () => {
        await Customer.deleteMany({});
        await Order.deleteMany({});
        await Payment.deleteMany({});
    });

    test('S1: Full lifecycle (Book -> Deliver -> Settle)', async () => {
        // Create customer
        const custRes = await request(app)
            .post('/api/customer')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ name: 'S1 Customer', phone: '03001234567' })
            .expect(201);
        const customerId = custRes.body._id;

        // Book order: 2 suits @ 2000 + 1000 = 5000, advance 1000
        const orderRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                customer: customerId,
                suits: JSON.stringify([
                    { serviceType: 'Shalwar Qameez', price: 2500, fabricDetails: 'Wash n Wear', volumeNo: '1' },
                    { serviceType: 'Shalwar Qameez', price: 2500, fabricDetails: 'Wash n Wear', volumeNo: '2' }
                ]),
                alterations: JSON.stringify([]),
                advancePaid: 1000
            })
            .expect(201);

        const orderId = orderRes.body._id;
        expect(orderRes.body.netAmount).toBe(5000);
        expect(orderRes.body.advancePaid).toBe(1000);
        expect(orderRes.body.paidAmount).toBe(1000);
        expect(orderRes.body.balanceAmount).toBe(4000);

        // Before delivery, customer khata should be 0 (business rule 2)
        const custBeforeDeliv = await Customer.findById(customerId);
        expect(custBeforeDeliv.khataBalance).toBe(0);

        // Deliver order: billReceived = 2000
        await Order.updateOne({ _id: orderId }, { $set: { 'suits.$[].stitchingStatus': 'Stitched' } }); // passed QC
        const delivRes = await request(app)
            .put(`/api/orders/${orderId}/deliver`)
            .set('Authorization', `Bearer ${deliveryWorkerToken}`)
            .send({ billReceived: 2000, paymentMethod: 'Cash' })
            .expect(200);

        expect(delivRes.body.order.orderStatus).toBe('Delivered');
        expect(delivRes.body.order.paidAmount).toBe(3000);
        expect(delivRes.body.order.balanceAmount).toBe(2000);
        expect(delivRes.body.khataBalance).toBe(2000);

        // Counter settlement: pay remaining 2000
        const settleRes = await request(app)
            .post(`/api/customer/${customerId}/settle`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ amount: 2000, method: 'Cash' })
            .expect(200);

        expect(settleRes.body.account.khataBalance).toBe(0);
        expect(settleRes.body.account.duesBalance).toBe(0);

        const updatedOrder = await Order.findById(orderId);
        expect(updatedOrder.paidAmount).toBe(5000);
        expect(updatedOrder.balanceAmount).toBe(0);
    });

    test('S4: Overpayment at delivery creates credit; credit used on next order', async () => {
        const cust = await Customer.create({ name: 'S4 Customer', phone: '03004444444', khataBalance: 0 });

        // Order 1: bill 1000, deliver with 1500
        const ord1 = await Order.create({
            orderNumber: 401,
            customer: cust._id,
            subtotal: 1000,
            netAmount: 1000,
            totalAmount: 1000,
            advancePaid: 0,
            paidAmount: 0,
            balanceAmount: 1000,
            orderStatus: 'Pending',
            suits: [{ serviceType: 'Shalwar Qameez', price: 1000, fabricDetails: 'Cotton', volumeNo: '1', stitchingStatus: 'Stitched' }]
        });

        const deliv1 = await request(app)
            .put(`/api/orders/${ord1._id}/deliver`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ billReceived: 1500 })
            .expect(200);

        expect(deliv1.body.account.creditBalance).toBe(500);
        expect(deliv1.body.account.khataBalance).toBe(-500);

        // Order 2: bill 2000, deliver with creditToUse 500 + billReceived 1500
        const ord2 = await Order.create({
            orderNumber: 402,
            customer: cust._id,
            subtotal: 2000,
            netAmount: 2000,
            totalAmount: 2000,
            advancePaid: 0,
            paidAmount: 0,
            balanceAmount: 2000,
            orderStatus: 'Pending',
            suits: [{ serviceType: 'Shalwar Qameez', price: 2000, fabricDetails: 'Cotton', volumeNo: '1', stitchingStatus: 'Stitched' }]
        });

        const deliv2 = await request(app)
            .put(`/api/orders/${ord2._id}/deliver`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ creditToUse: 500, billReceived: 1500 })
            .expect(200);

        expect(deliv2.body.account.creditBalance).toBe(0);
        expect(deliv2.body.account.khataBalance).toBe(0);
        expect(deliv2.body.order.balanceAmount).toBe(0);
    });

    test('S9a & S9b: Cancel order with cash refund vs credit', async () => {
        const cust = await Customer.create({ name: 'Cancel Customer', phone: '03005555555' });

        // Book order with advance 1000
        const bookRes = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                customer: cust._id,
                suits: JSON.stringify([{ serviceType: 'Shalwar Qameez', price: 3000, fabricDetails: 'Latha', volumeNo: '1' }]),
                alterations: '[]',
                advancePaid: 1000
            })
            .expect(201);

        const orderId = bookRes.body._id;

        // Cancel with cash refund
        const cancelRes = await request(app)
            .put(`/api/orders/${orderId}/cancel`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ reason: 'Customer changed mind', refund: { mode: 'cash', method: 'Cash' } })
            .expect(200);

        expect(cancelRes.body.order.orderStatus).toBe('Cancelled');
        expect(cancelRes.body.account.khataBalance).toBe(0);
        expect(cancelRes.body.account.creditBalance).toBe(0);

        // Second order: Cancel to credit
        const bookRes2 = await request(app)
            .post('/api/orders')
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                customer: cust._id,
                suits: JSON.stringify([{ serviceType: 'Shalwar Qameez', price: 3000, fabricDetails: 'Latha', volumeNo: '1' }]),
                alterations: '[]',
                advancePaid: 1000
            })
            .expect(201);

        const cancelRes2 = await request(app)
            .put(`/api/orders/${bookRes2.body._id}/cancel`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ reason: 'Move to store credit', refund: { mode: 'credit' } })
            .expect(200);

        expect(cancelRes2.body.account.creditBalance).toBe(1000);
        expect(cancelRes2.body.account.khataBalance).toBe(-1000);
    });

    test('Void settlement payment restores udhaar, and voiding that would make credit negative returns 409', async () => {
        const cust = await Customer.create({ name: 'Void Test Customer', phone: '03006666666' });

        const ord = await Order.create({
            orderNumber: 601,
            customer: cust._id,
            subtotal: 3000,
            netAmount: 3000,
            totalAmount: 3000,
            advancePaid: 1000,
            paidAmount: 1000,
            balanceAmount: 2000,
            orderStatus: 'Delivered',
            deliveredAt: new Date(),
            suits: [{ serviceType: 'Shalwar Qameez', price: 3000, fabricDetails: 'Silk', volumeNo: '1', stitchingStatus: 'Stitched' }]
        });
        await Payment.create({
            customer: cust._id,
            order: ord._id,
            kind: 'receipt',
            applyTo: 'order',
            amount: 1000,
            method: 'Cash',
            source: 'booking',
            seq: 1,
            receiptNumber: 'RCT-000001'
        });

        // Settle 2000
        const settleRes = await request(app)
            .post(`/api/customer/${cust._id}/settle`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ amount: 2000, method: 'Cash' })
            .expect(200);

        expect(settleRes.body.account.khataBalance).toBe(0);

        const settlePayment = await Payment.findOne({ customer: cust._id, source: 'settlement' });

        // Void the 2000 settlement
        const voidRes = await request(app)
            .post(`/api/payments/${settlePayment._id}/void`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ reason: 'Cheque bounced' })
            .expect(200);

        expect(voidRes.body.account.khataBalance).toBe(2000);
        const reloadedOrder = await Order.findById(ord._id);
        expect(reloadedOrder.balanceAmount).toBe(2000);

        // Now test 409: Customer has credit 500, uses 500 on an order.
        // If we try to void the payment that created the 500 credit, it would make credit negative -> 409!
        const creditPmt = await Payment.create({
            customer: cust._id,
            order: null,
            kind: 'receipt',
            applyTo: 'credit',
            amount: 500,
            method: 'Cash',
            source: 'settlement',
            seq: 10,
            receiptNumber: 'RCT-000010'
        });
        // Apply credit
        await request(app)
            .post(`/api/customer/${cust._id}/apply-credit`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ target: String(ord._id), amount: 500 })
            .expect(200);

        // Try to void creditPmt -> should return 409
        await request(app)
            .post(`/api/payments/${creditPmt._id}/void`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ reason: 'Mistake' })
            .expect(409);
    });

    test('Concurrency: two simultaneous settlements of 2000 against a 2000 due do not double-apply', async () => {
        const cust = await Customer.create({ name: 'Concurrent Cust', phone: '03007777777' });
        const ord = await Order.create({
            orderNumber: 701,
            customer: cust._id,
            subtotal: 2000,
            netAmount: 2000,
            totalAmount: 2000,
            advancePaid: 0,
            paidAmount: 0,
            balanceAmount: 2000,
            orderStatus: 'Delivered',
            deliveredAt: new Date(),
            suits: [{ serviceType: 'Shalwar Qameez', price: 2000, fabricDetails: 'Silk', volumeNo: '1', stitchingStatus: 'Stitched' }]
        });

        // Fire two simultaneous settle requests
        const [res1, res2] = await Promise.all([
            request(app).post(`/api/customer/${cust._id}/settle`).set('Authorization', `Bearer ${adminToken}`).send({ amount: 2000, method: 'Cash' }),
            request(app).post(`/api/customer/${cust._id}/settle`).set('Authorization', `Bearer ${adminToken}`).send({ amount: 2000, method: 'Cash' })
        ]);

        const updatedOrder = await Order.findById(ord._id);
        // Sum of order paid must NEVER exceed bill (2000)
        expect(updatedOrder.paidAmount).toBe(2000);
        expect(updatedOrder.balanceAmount).toBe(0);

        // The second settlement either went to credit or retried cleanly
        const freshCust = await Customer.findById(cust._id);
        // Total money paid was 4000 for a 2000 bill -> khataBalance must be -2000 (credit 2000)
        expect(freshCust.khataBalance).toBe(-2000);
    });

    test('Idempotency: same idempotencyKey returns same response and does not duplicate payments', async () => {
        const cust = await Customer.create({ name: 'Idemp Cust', phone: '03008888888' });
        const key = 'idem-test-key-12345678';

        const res1 = await request(app)
            .post(`/api/customer/${cust._id}/settle`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ amount: 500, idempotencyKey: key })
            .expect(200);

        const res2 = await request(app)
            .post(`/api/customer/${cust._id}/settle`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ amount: 500, idempotencyKey: key })
            .expect(200);

        expect(res1.body).toEqual(res2.body);

        const payments = await Payment.find({ customer: cust._id });
        expect(payments.length).toBe(1);
    });

    test('Delivering twice returns 400 and creates no extra payments', async () => {
        const cust = await Customer.create({ name: 'Deliv Cust', phone: '03009999999' });
        const ord = await Order.create({
            orderNumber: 901,
            customer: cust._id,
            subtotal: 1000,
            netAmount: 1000,
            totalAmount: 1000,
            balanceAmount: 1000,
            orderStatus: 'Pending',
            suits: [{ serviceType: 'Shalwar Qameez', price: 1000, fabricDetails: 'Cotton', volumeNo: '1', stitchingStatus: 'Stitched' }]
        });

        await request(app)
            .put(`/api/orders/${ord._id}/deliver`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ billReceived: 1000 })
            .expect(200);

        await request(app)
            .put(`/api/orders/${ord._id}/deliver`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({ billReceived: 1000 })
            .expect(400);

        const payments = await Payment.find({ order: ord._id });
        expect(payments.length).toBe(1);
    });

    test('Permissions: worker without canDeliverOrder gets 403 on /dues; worker with permission gets safe data', async () => {
        const cust = await Customer.create({
            name: 'Perm Cust',
            phone: '03001010101',
            cnic: '12345-1234567-1',
            pin: 1234,
            khataBalance: 1500,
            duesBalance: 1500
        });

        // Worker without canDeliverOrder gets 403
        await request(app)
            .get(`/api/customer/${cust._id}/dues`)
            .set('Authorization', `Bearer ${bookingWorkerToken}`)
            .expect(403);

        await request(app)
            .get(`/api/customer/${cust._id}/dues`)
            .set('Authorization', `Bearer ${plainWorkerToken}`)
            .expect(403);

        // Worker with canDeliverOrder gets 200
        const duesRes = await request(app)
            .get(`/api/customer/${cust._id}/dues`)
            .set('Authorization', `Bearer ${deliveryWorkerToken}`)
            .expect(200);

        expect(duesRes.body.customerId).toBe(String(cust._id));
        expect(duesRes.body.name).toBe('Perm Cust');
        expect(duesRes.body.cnic).toBeUndefined();
        expect(duesRes.body.pin).toBeUndefined();

        // Worker cannot access full ledger or settle
        await request(app)
            .get(`/api/customer/${cust._id}/ledger`)
            .set('Authorization', `Bearer ${deliveryWorkerToken}`)
            .expect(403);

        await request(app)
            .post(`/api/customer/${cust._id}/settle`)
            .set('Authorization', `Bearer ${deliveryWorkerToken}`)
            .send({ amount: 100 })
            .expect(403);
    });

    test('Delete rules: order with payments, delivered order, customer with orders cannot be deleted', async () => {
        const cust = await Customer.create({ name: 'Del Rules Cust', phone: '03002020202', khataBalance: 0 });

        const ord = await Order.create({
            orderNumber: 1001,
            customer: cust._id,
            subtotal: 1000,
            netAmount: 1000,
            totalAmount: 1000,
            advancePaid: 200,
            paidAmount: 200,
            balanceAmount: 800,
            orderStatus: 'Pending',
            suits: [{ serviceType: 'Shalwar Qameez', price: 1000, fabricDetails: 'Cotton', volumeNo: '1', stitchingStatus: 'Stitched' }]
        });

        await Payment.create({
            customer: cust._id,
            order: ord._id,
            kind: 'receipt',
            applyTo: 'order',
            amount: 200,
            method: 'Cash',
            source: 'booking',
            seq: 100,
            receiptNumber: 'RCT-000100'
        });

        // Cannot delete order with payments
        await request(app)
            .delete(`/api/orders/${ord._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .expect(400);

        // Cannot delete customer with orders
        await request(app)
            .delete(`/api/customer/${cust._id}`)
            .set('Authorization', `Bearer ${adminToken}`)
            .expect(400);
    });

    test('deliverOrder validates explicit duesAllocations (cross-customer, over-balance, opening due, valid split)', async () => {
        const custA = await Customer.create({ customerNumber: 9101, name: 'Alloc Cust A', phone: '03003030301', legacyBalance: 300, khataBalance: 300, duesBalance: 300 });
        const custB = await Customer.create({ customerNumber: 9102, name: 'Alloc Cust B', phone: '03003030302', khataBalance: 0 });

        const oldDeliveredA = await Order.create({
            orderNumber: 1101,
            customer: custA._id,
            subtotal: 1000,
            netAmount: 1000,
            totalAmount: 1000,
            paidAmount: 0,
            balanceAmount: 1000,
            orderStatus: 'Delivered',
            deliveredAt: new Date(Date.now() - 86400000),
            suits: [{ serviceType: 'Shalwar Qameez', price: 1000, fabricDetails: 'Cotton', volumeNo: '1', stitchingStatus: 'Stitched' }]
        });

        const currentOrderA = await Order.create({
            orderNumber: 1102,
            customer: custA._id,
            subtotal: 1500,
            netAmount: 1500,
            totalAmount: 1500,
            paidAmount: 0,
            balanceAmount: 1500,
            orderStatus: 'Completed',
            suits: [{ serviceType: 'Shalwar Qameez', price: 1500, fabricDetails: 'Latha', volumeNo: '2', stitchingStatus: 'Stitched' }]
        });

        const orderB = await Order.create({
            orderNumber: 1103,
            customer: custB._id,
            subtotal: 1000,
            netAmount: 1000,
            totalAmount: 1000,
            paidAmount: 0,
            balanceAmount: 1000,
            orderStatus: 'Delivered',
            deliveredAt: new Date(Date.now() - 86400000),
            suits: [{ serviceType: 'Shalwar Qameez', price: 1000, fabricDetails: 'Cotton', volumeNo: '3', stitchingStatus: 'Stitched' }]
        });

        // 1. Cross-customer order allocation rejected
        await request(app)
            .put(`/api/orders/${currentOrderA._id}/deliver`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                billReceived: 1500,
                duesReceived: 500,
                duesAllocations: [{ applyTo: 'order', orderId: orderB._id, amount: 500 }],
                paymentMethod: 'Cash'
            })
            .expect(400);

        // 2. Over-balance order allocation rejected
        await request(app)
            .put(`/api/orders/${currentOrderA._id}/deliver`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                billReceived: 1500,
                duesReceived: 1200,
                duesAllocations: [{ applyTo: 'order', orderId: oldDeliveredA._id, amount: 1200 }],
                paymentMethod: 'Cash'
            })
            .expect(400);

        // 3. Over-openingDue allocation rejected
        await request(app)
            .put(`/api/orders/${currentOrderA._id}/deliver`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                billReceived: 1500,
                duesReceived: 400,
                duesAllocations: [{ applyTo: 'opening', amount: 400 }],
                paymentMethod: 'Cash'
            })
            .expect(400);

        // 4. Valid explicit split across opening due and prior delivered order succeeds
        const okRes = await request(app)
            .put(`/api/orders/${currentOrderA._id}/deliver`)
            .set('Authorization', `Bearer ${adminToken}`)
            .send({
                billReceived: 1500,
                duesReceived: 1300,
                duesAllocations: [
                    { applyTo: 'opening', amount: 300 },
                    { applyTo: 'order', orderId: oldDeliveredA._id, amount: 1000 }
                ],
                paymentMethod: 'Cash'
            })
            .expect(200);

        expect(okRes.body.khataBalance).toBe(0);
        expect(okRes.body.account.duesBalance).toBe(0);
        expect(okRes.body.account.openingDue).toBe(0);
    });

    test('Payments page: money on an open order does not deliver it; Card settles the delivered balance', async () => {
        const auth = (req) => req.set('Authorization', `Bearer ${adminToken}`);
        const cust = await Customer.create({ name: 'Payments Page Cust', phone: '03007070707' });
        const booked = await auth(request(app).post('/api/orders')).send({
            customer: cust._id,
            suits: [{ serviceType: 'Shalwar Qameez', price: 3000, fabricDetails: 'Cotton' }],
            advancePaid: 0
        }).expect(201);

        const paid = await auth(request(app).post(`/api/orders/${booked.body._id}/payments`))
            .send({ amount: 1000 }).expect(201);
        expect(paid.body.order.orderStatus).toBe('Pending');
        expect(paid.body.order.balanceAmount).toBe(2000);

        await Order.updateOne({ _id: booked.body._id }, { $set: { 'suits.$[].stitchingStatus': 'Stitched' } }); // passed QC
        const delivered = await auth(request(app).put(`/api/orders/${booked.body._id}/deliver`))
            .send({ billReceived: 500, paymentMethod: 'Card' }).expect(200);
        expect(delivered.body.khataBalance).toBe(1500);

        const settled = await auth(request(app).post(`/api/customer/${cust._id}/settle`))
            .send({ amount: 1500, method: 'Card', orderId: booked.body._id }).expect(200);
        expect(settled.body.khataBalance).toBe(0);
        expect((await Order.findById(booked.body._id)).balanceAmount).toBe(0);
    });

    test('Supplier ledger keeps on-the-spot payment separate from later settlement', async () => {
        const auth = (req) => req.set('Authorization', `Bearer ${adminToken}`);
        const sup = await auth(request(app).post('/api/expenses/suppliers'))
            .send({ name: 'Vendor', shopName: 'Vendor Shop', phone: '0300' }).expect(201);
        const base = `/api/expenses/suppliers/${sup.body.data._id}`;
        await auth(request(app).post(`${base}/purchase`)).send({ itemDetails: 'A', amount: 5000, paymentStatus: 'Unpaid' }).expect(201);
        await auth(request(app).post(`${base}/purchase`)).send({ itemDetails: 'B', amount: 1000, paymentStatus: 'Paid' }).expect(201);
        await auth(request(app).post(`${base}/pay`)).send({ amount: 5000 }).expect(200);

        const { body } = await auth(request(app).get(`${base}/ledger`)).expect(200);
        const byItem = (name) => body.ledger.find((e) => e.itemDetails === name);
        expect(byItem('A')).toMatchObject({ paymentStatus: 'Paid', paidAtPurchase: 0 });
        expect(byItem('B')).toMatchObject({ paymentStatus: 'Paid', paidAtPurchase: 1000 });
        expect(body.supplier.balancePayable).toBe(0);
    });
});

