'use strict';
process.env.JWT_SECRET = 'test-jwt-secret-worker-supplier';
process.env.NODE_ENV = 'test';

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const app = require('../server');
const User = require('../models/User');
const Session = require('../models/Session');
const Worker = require('../models/Worker');
const WorkerLedger = require('../models/WorkerLedger');
const WorkerPayment = require('../models/WorkerPayment');
const Customer = require('../models/Customer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const Supplier = require('../models/Supplier');
const SupplierLedger = require('../models/SupplierLedger');
const IdempotencyKey = require('../models/IdempotencyKey');

describe('Worker, supplier and report accounting', () => {
    let replSet;
    let token;
    let counter = 0;

    const call = (method, path, body) =>
        request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token}`).send(body);
    const summary = async (query = '') => (await call('get', `/workers/analytics/financial-summary${query}`).expect(200)).body;
    const phone = () => `0300${String(++counter).padStart(7, '0')}`;
    const makeWorker = (data = {}) =>
        Worker.create({ name: 'Karigar', phone: phone(), password: 'Password123', perSuitWage: 1000, ...data });
    const wage = (worker, amount, date = '2026-02-10') =>
        WorkerLedger.create({ worker: worker._id, type: 'suit', amount, description: 'Suit', date });
    const FEB = { startDate: '2026-02-01', endDate: '2026-02-28' };

    beforeAll(async () => {
        replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(replSet.getUri());
        await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
        const admin = await User.create({ name: 'Admin', email: 'admin@test.com', password: 'Password123', role: 'admin' });
        const session = await Session.create({
            user: admin._id, userModel: 'User', refreshTokenHash: 'hash', expiresAt: new Date(Date.now() + 3600000)
        });
        token = jwt.sign({ id: admin._id, role: 'admin', sid: session._id, tv: admin.tokenVersion || 0 }, process.env.JWT_SECRET);
    }, 120000);

    afterAll(async () => {
        await mongoose.disconnect();
        if (replSet) await replSet.stop();
    });

    beforeEach(() =>
        Promise.all([Worker, WorkerLedger, WorkerPayment, Customer, Order, Payment, Supplier, SupplierLedger, IdempotencyKey]
            .map((m) => m.deleteMany({}))));

    test('salary deducts an advance taken before the period, and carries the rest forward', async () => {
        const worker = await makeWorker();
        await call('post', `/workers/${worker._id}/advance`, { amount: 5000, operation: 'add', date: '2026-01-05' }).expect(200);
        await wage(worker, 4000);
        await wage(worker, 700, '2026-01-20'); // earned before the period: must stay pending

        const dry = await call('get', `/workers/${worker._id}/calculate-salary?startDate=${FEB.startDate}&endDate=${FEB.endDate}`).expect(200);
        expect(dry.body).toMatchObject({ totalEarned: 4000, totalAdvance: 5000, deductedAdvance: 4000, carryForwardAdvance: 1000, netPaid: 0 });

        const paid = await call('post', `/workers/${worker._id}/pay-salary`, FEB).expect(201);
        expect(paid.body.payment.netPaid).toBe(0);
        expect(paid.body.worker.advanceAmount).toBe(1000);

        await wage(worker, 3000, '2026-03-10');
        const march = await call('post', `/workers/${worker._id}/pay-salary`, { startDate: '2026-03-01', endDate: '2026-03-31' }).expect(201);
        expect(march.body.payment).toMatchObject({ totalEarned: 3000, totalAdvance: 1000, netPaid: 2000 });
        expect(march.body.worker.advanceAmount).toBe(0);
        expect((await WorkerLedger.find({ worker: worker._id, status: 'Pending' })).map((e) => e.amount)).toEqual([700]);
    });

    test('two simultaneous salary requests pay only once', async () => {
        const worker = await makeWorker();
        await wage(worker, 4000);
        const results = await Promise.all([1, 2].map(() => call('post', `/workers/${worker._id}/pay-salary`, FEB)));
        expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
        expect(await WorkerPayment.countDocuments({ worker: worker._id })).toBe(1);
    });

    test('a double-clicked supplier payment is recorded once; a genuine second payment is allowed', async () => {
        const supplier = await Supplier.create({ name: 'S', shopName: 'Shop', phone: '1' });
        const base = `/expenses/suppliers/${supplier._id}`;
        await call('post', `${base}/purchase`, { itemDetails: 'A', amount: 3000, paymentStatus: 'Unpaid' }).expect(201);

        const results = await Promise.all([1, 2].map(() => call('post', `${base}/pay`, { amount: 1000, idempotencyKey: 'same-click-1' })));
        expect(results.map((r) => r.status)).toEqual([200, 200]);
        expect(await Supplier.findById(supplier._id)).toMatchObject({ totalPaid: 1000, balancePayable: 2000 });

        await call('post', `${base}/pay`, { amount: 1000, idempotencyKey: 'second-click' }).expect(200);
        expect(await Supplier.findById(supplier._id)).toMatchObject({ totalPaid: 2000, balancePayable: 1000 });

        // Without a key: two requests for the full balance can still not overpay
        const full = await Promise.all([1, 2].map(() => call('post', `${base}/pay`, { amount: 1000 })));
        expect(full.map((r) => r.status).sort()).toEqual([200, 400]);
        expect(await Supplier.findById(supplier._id)).toMatchObject({ totalPaid: 3000, balancePayable: 0 });
    });

    test('karigar payable is net of advances, per karigar, and ignores deleted karigars', async () => {
        const [a, b] = [await makeWorker(), await makeWorker()];
        await wage(a, 5000);
        await call('post', `/workers/${a._id}/advance`, { amount: 2000, operation: 'add' }).expect(200);
        await wage(b, 1000);
        await call('post', `/workers/${b._id}/advance`, { amount: 4000, operation: 'add' }).expect(200);
        await wage({ _id: new mongoose.Types.ObjectId() }, 9000);

        const { workerExpenses } = await summary('?startDate=2020-01-01&endDate=2020-01-31');
        expect(workerExpenses.totalWorkerNetPayable).toBe(3000);
        expect(workerExpenses.totalWorkerAdvanceOutstanding).toBe(3000);
    });

    test('receiving counts money only in the period it was received', async () => {
        const customer = await Customer.create({ name: 'C', phone: phone() });
        await call('post', '/orders', {
            customer: customer._id, bookingDate: '2025-01-10', advancePaid: 1500,
            suits: [{ serviceType: 'Shalwar Qameez', price: 2000, fabricDetails: 'f' }]
        }).expect(201);
        expect((await summary('?startDate=2025-01-01&endDate=2025-01-31')).totalAdvanceReceived).toBe(0);
        expect((await summary()).totalAdvanceReceived).toBe(1500);
    });

    test('a suit of a delivered order cannot be rejected, so the wage survives', async () => {
        const worker = await makeWorker();
        const customer = await Customer.create({ name: 'C', phone: phone() });
        const { body: order } = await call('post', '/orders', {
            customer: customer._id, suits: [{ serviceType: 'Shalwar Qameez', price: 2000, fabricDetails: 'f' }]
        }).expect(201);
        const suit = `/workers/suits/${order._id}/${order.suits[0]._id}`;
        await call('put', `${suit}/assign-stage`, { stage: 'stitching', workerId: worker._id }).expect(200);
        await call('put', `${suit}/approve`).expect(200);
        await call('put', `${suit}/reject`, {}).expect(200); // still allowed before delivery
        await call('put', `${suit}/approve`).expect(200);
        await call('put', `/orders/${order._id}/deliver`, { billReceived: 2000 }).expect(200);

        await call('put', `${suit}/reject`, {}).expect(400);
        expect(await WorkerLedger.countDocuments({ worker: worker._id, type: 'suit' })).toBe(1);
    });

    test('editing a karigar never changes the advance; a karigar with pending entries cannot be deleted', async () => {
        const worker = await makeWorker();
        await call('post', `/workers/${worker._id}/advance`, { amount: 5000, operation: 'add' }).expect(200);
        const edited = await call('put', `/workers/${worker._id}`, { name: 'New Name', advanceAmount: 0 }).expect(200);
        expect(edited.body).toMatchObject({ name: 'New Name', advanceAmount: 5000 });

        await call('delete', `/workers/${worker._id}`).expect(400);
        await WorkerLedger.updateMany({ worker: worker._id }, { status: 'Paid' });
        await call('delete', `/workers/${worker._id}`).expect(200);
    });

    test('orders are filtered by payment status across all pages', async () => {
        const customer = await Customer.create({ name: 'C', phone: phone() });
        const add = (orderNumber, paidAmount, orderStatus = 'Pending') =>
            Order.create({ orderNumber, customer: customer._id, netAmount: 1000, totalAmount: 1000, paidAmount, balanceAmount: orderStatus === 'Cancelled' ? 0 : 1000 - paidAmount, orderStatus });
        for (let i = 1; i <= 12; i++) await add(i, 0);
        await add(13, 400);
        await add(14, 1000);
        await add(15, 0, 'Cancelled');

        const get = async (q) => (await call('get', `/orders?limit=10&${q}`).expect(200)).body;
        const page2 = await get('page=2&paymentStatus=unpaid');
        expect(page2.data).toHaveLength(2);
        expect(page2.pagination).toMatchObject({ totalRecords: 12, totalPages: 2 });
        expect((await get('page=1&paymentStatus=partial')).data.map((o) => o.orderNumber)).toEqual([13]);
        expect((await get('page=1&paymentStatus=paid')).data.map((o) => o.orderNumber)).toEqual([14]);
        expect((await get('page=1&paymentStatus=unpaid&search=5')).data.map((o) => o.orderNumber)).toEqual([5]);
        expect((await get('page=2')).data).toHaveLength(5);
    });
});
