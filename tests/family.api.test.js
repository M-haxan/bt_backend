'use strict';
process.env.JWT_SECRET = 'test-jwt-secret-family';
process.env.NODE_ENV = 'test';

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const app = require('../server');
const User = require('../models/User');
const Session = require('../models/Session');
const Customer = require('../models/Customer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');

describe('Family group and suit-by-suit delivery', () => {
    let replSet;
    let token;
    let counter = 0;

    const call = (method, path, body) =>
        request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token}`).send(body);
    const phone = () => `0300${String(++counter).padStart(7, '0')}`;
    const makeCustomer = async (name) => (await call('post', '/customer', { name, phone: phone() }).expect(201)).body;
    const addMember = async (headId, name, relation = 'Son') =>
        (await call('post', `/customer/${headId}/family/members`, { name, relation }).expect(201)).body.member;
    const suit = (price, wearer, serviceType = 'Kurta') => ({ serviceType, price, wearer, fabricDetails: 'Cotton', volumeNo: '1' });
    const book = async (customer, suits, extra = {}) => {
        const order = (await call('post', '/orders', { customer, suits, alterations: [], ...extra }).expect(201)).body;
        await Order.updateOne({ _id: order._id }, { $set: { 'suits.$[].stitchingStatus': 'Stitched' } }); // passed QC
        return order;
    };
    const deliver = (order, suitIdx, extra = {}) =>
        call('put', `/orders/${order._id}/deliver`, { suitIds: suitIdx.map((i) => order.suits[i]._id), billReceived: 0, ...extra });
    const khata = async (id) => (await call('get', `/customer/${id}/ledger`).expect(200)).body;
    const summary = async (query = '') => (await call('get', `/workers/analytics/financial-summary${query}`).expect(200)).body;

    // Father + Ali + Hamza, bill 7300, advance 3000
    const ahmedOrder = async (extra = {}) => {
        const head = await makeCustomer('Ahmed');
        const ali = await addMember(head._id, 'Ali');
        const hamza = await addMember(head._id, 'Hamza');
        const order = await book(head._id, [
            suit(2500, head._id, 'Shalwar Qameez'), suit(1800, ali._id), suit(3000, hamza._id, 'Waistcoat')
        ], { advancePaid: 3000, ...extra });
        return { head, ali, hamza, order };
    };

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

    beforeEach(() => Promise.all([Customer, Order, Payment].map((m) => m.deleteMany({}))));

    test('members need only a name, share the family number, and any member finds the family', async () => {
        const head = await makeCustomer('Ahmed');
        const ali = await addMember(head._id, 'Ali');
        await addMember(head._id, 'Hamza');
        await makeCustomer('Stranger');
        expect(ali.phone).toBeUndefined();

        const family = (await call('get', `/customer/${ali._id}/family`).expect(200)).body;
        expect(family.head.name).toBe('Ahmed');
        expect(family.members.map((m) => m.name)).toEqual(['Ali', 'Hamza']);
        expect(family.familyNumber).toBeGreaterThan(100);

        for (const search of ['Hamza', head.phone, `F-${family.familyNumber}`]) {
            const found = (await call('get', `/customer?search=${encodeURIComponent(search)}`).expect(200)).body;
            expect(found.map((c) => c.name).sort()).toEqual(['Ahmed', 'Ali', 'Hamza']);
        }

        await call('post', `/customer/${head._id}/family/members`, { name: ' ali ' }).expect(400);
        await call('post', `/customer/${ali._id}/family/members`, { name: 'Grandson' }).expect(400);
        await call('delete', `/customer/${head._id}`).expect(400);
    });

    test('the same member sent twice at once is added once', async () => {
        const head = await makeCustomer('Ahmed');
        const send = () => call('post', `/customer/${head._id}/family/members`, { name: 'Ali' });
        const codes = (await Promise.all([send(), send()])).map((r) => r.status).sort();
        expect(codes).toEqual([201, 400]);
        expect(await Customer.countDocuments({ familyHead: head._id })).toBe(1);
    });

    test('orders go under the head, and only family members can be wearers', async () => {
        const { head, ali, order } = await ahmedOrder();
        const stranger = await makeCustomer('Stranger');
        await call('post', '/orders', { customer: ali._id, suits: [suit(1000)], alterations: [] }).expect(400);
        await call('post', '/orders', { customer: head._id, suits: [suit(1000, stranger._id)], alterations: [] }).expect(400);

        // An edit that sends the whole wearer object (as the page loads it) keeps the wearer
        const full = (await call('get', `/orders/${order._id}`).expect(200)).body;
        await call('put', `/orders/${order._id}`, { suits: full.suits }).expect(200);
        expect((await Order.findById(order._id)).suits.map((s) => String(s.wearer))).toEqual(order.suits.map((s) => s.wearer._id));
        await call('delete', `/customer/${ali._id}`).expect(400);
    });

    test('khata counts only delivered suits and names the wearer', async () => {
        const { head, order } = await ahmedOrder();
        expect((await khata(head._id)).account.duesBalance).toBe(0);

        const first = (await deliver(order, [0, 1]).expect(200)).body;
        expect(first.order.orderStatus).toBe('In Progress');
        expect(first.deliveryBreakdown).toMatchObject({ deliveryAmount: 4300, billDue: 1300, orderUdhaarRemaining: 1300, orderBalance: 4300, remainingItems: 1 });
        expect(first.account.khataBalance).toBe(1300);
        expect(first.openOrders[0].due).toBe(1300);

        await call('post', `/customer/${head._id}/settle`, { amount: 1000, orderId: order._id }).expect(200);
        expect((await khata(head._id)).khataBalance).toBe(300);

        const last = (await deliver(order, [2]).expect(200)).body;
        expect(last.order.orderStatus).toBe('Delivered');
        expect(last.account.khataBalance).toBe(3300);

        const statement = await khata(head._id);
        expect(statement.entries[statement.entries.length - 1].balance).toBe(3300);
        const lines = statement.entries.filter((e) => e.type === 'delivery');
        expect(lines.map((e) => [e.amount, e.delta])).toEqual([[2500, 0], [1800, 1300], [3000, 3000]]);
        ['Ahmed (Shalwar Qameez)', 'Ali (Kurta)', 'Hamza (Waistcoat)'].forEach((who, i) => expect(lines[i].description).toContain(who));

        await deliver(order, [2]).expect(400);
    });

    test('the slip of every delivery is kept and does not change later', async () => {
        const { head, order } = await ahmedOrder();
        await deliver(order, [0, 1]).expect(200);
        const second = await book(head._id, [suit(1000)]);
        await call('put', `/orders/${second._id}/deliver`, { billReceived: 600, duesReceived: 300, paymentMethod: 'JazzCash' }).expect(200);
        await call('post', `/customer/${head._id}/settle`, { amount: 500, orderId: order._id }).expect(200);

        const slipOf = async (id) => (await call('get', `/orders/${id}`).expect(200)).body.deliveries[0].slip;
        expect(await slipOf(order._id)).toMatchObject({ totalBill: 7300, paidBefore: 3000, received: 0, balance: 1300, remainingItems: 1, previousDues: [], previousDuesLeft: 0 });
        expect(await slipOf(second._id)).toMatchObject({
            totalBill: 1000, paidBefore: 0, received: 900, duesReceived: 300, paymentMethod: 'JazzCash', balance: 400,
            remainingItems: 0, previousDues: [{ amount: 1300 }], previousDuesLeft: 1000
        });
    });

    test('advance above the delivered value stays on the order, not as credit', async () => {
        const { head, order } = await ahmedOrder({ advancePaid: 5000 });
        const r = (await deliver(order, [1]).expect(200)).body;
        expect(r.account).toMatchObject({ duesBalance: 0, creditBalance: 0, khataBalance: 0 });
        expect(r.deliveryBreakdown.advanceHeld).toBe(3200);
        expect((await deliver(order, [0, 2]).expect(200)).body.account.khataBalance).toBe(2300);
        expect((await khata(head._id)).khataBalance).toBe(2300);
    });

    test('a discount is shared by price and all deliveries add up to the bill', async () => {
        const { order } = await ahmedOrder({ discountPercent: 7, advancePaid: 0 });
        expect(order.netAmount).toBe(6789);
        const a = (await deliver(order, [0]).expect(200)).body;
        const b = (await deliver(order, [1]).expect(200)).body;
        const c = (await deliver(order, [2]).expect(200)).body;
        expect([a, b, c].map((r) => r.deliveryBreakdown.deliveryAmount)).toEqual([2325, 1674, 2790]);
        expect(c.account.khataBalance).toBe(6789);
    });

    test('delivered suits are locked while the rest can still be edited', async () => {
        const { order } = await ahmedOrder();
        await deliver(order, [1]).expect(200);
        const suits = order.suits.map((s) => ({ ...s, wearer: s.wearer._id }));

        suits[1].price = 1; // delivered: ignored
        suits[2].price = 3500; // still open: accepted
        await call('put', `/orders/${order._id}`, { suits }).expect(200);
        const saved = await Order.findById(order._id);
        expect(saved.suits.map((s) => s.price)).toEqual([2500, 1800, 3500]);
        expect(saved.netAmount).toBe(7800);

        await call('put', `/orders/${order._id}`, { suits: [suits[0], suits[2]] }).expect(400);
        await call('put', `/orders/${order._id}`, { suits: [suits[1]] }).expect(400);
        await call('put', `/orders/${order._id}`, { discountPercent: 10 }).expect(400);
        await call('delete', `/orders/${order._id}`).expect(400);
        await call('put', `/workers/suits/${order._id}/${order.suits[1]._id}/reject`, {}).expect(400);
        await call('put', `/workers/suits/${order._id}/${order.suits[0]._id}/reject`, {}).expect(200);
    });

    test('a suit that has not passed QC cannot be delivered', async () => {
        const { order } = await ahmedOrder();
        const setStatus = (i, stitchingStatus) => Order.updateOne({ _id: order._id }, { $set: { [`suits.${i}.stitchingStatus`]: stitchingStatus } });
        for (const status of ['Pending', 'Assigned', 'Submitted for Inspection', 'Rework Required']) {
            await setStatus(2, status);
            const { body } = await deliver(order, [0, 2]).expect(400);
            expect(body.message).toContain(`${order.suits[2].suitNumber} has not passed QC`);
        }
        await call('put', `/orders/${order._id}/deliver`, { billReceived: 0 }).expect(400); // everything that is left
        expect((await Order.findById(order._id)).deliveries).toHaveLength(0);

        await deliver(order, [0, 1]).expect(200); // the finished ones can go
        await setStatus(2, 'Stitched');
        expect((await deliver(order, [2]).expect(200)).body.order.orderStatus).toBe('Delivered');
    });

    test('alterations keep their wearer and are delivered like suits', async () => {
        const head = await makeCustomer('Ahmed');
        const ali = await addMember(head._id, 'Ali');
        const order = await book(head._id, [suit(2000, head._id)], { alterations: [{ description: 'Shalwar short', price: 300, wearer: ali._id }] });
        expect(order.alterations[0].wearer.name).toBe('Ali');
        const r = (await call('put', `/orders/${order._id}/deliver`, { alterationIds: [order.alterations[0]._id], billReceived: 0 }).expect(200)).body;
        expect(r.account.khataBalance).toBe(300);
        await call('put', `/orders/${order._id}`, { alterations: [] }).expect(200); // delivered one survives
        expect((await Order.findById(order._id)).alterations).toHaveLength(1);
        expect((await call('put', `/orders/${order._id}/deliver`, { billReceived: 2300 }).expect(200)).body.account.khataBalance).toBe(0);
    });

    test('cancelling the remaining suits bills only what was delivered and returns the extra money', async () => {
        const { head, order } = await ahmedOrder({ advancePaid: 5000 });
        await deliver(order, [0, 1]).expect(200);
        await call('put', `/orders/${order._id}/cancel`, { reason: 'Not needed' }).expect(400); // 700 must go somewhere
        const r = (await call('put', `/orders/${order._id}/cancel`, { reason: 'Not needed', refund: { mode: 'credit' } }).expect(200)).body;
        expect(r.order).toMatchObject({ orderStatus: 'Delivered', netAmount: 4300, paidAmount: 4300, balanceAmount: 0 });
        expect(r.order.cancelledItems[0]).toMatchObject({ wearerName: 'Hamza', price: 3000 });
        expect(r.account).toMatchObject({ duesBalance: 0, creditBalance: 700 });
        const statement = await khata(head._id);
        expect(statement.entries[statement.entries.length - 1].balance).toBe(-700);
        expect((await summary()).totalRevenue).toBe(4300);
    });

    test('sales count each suit on the day it was handed over', async () => {
        const { order } = await ahmedOrder();
        await deliver(order, [0, 1]).expect(200);
        const first = await summary();
        expect(first.totalRevenue).toBe(4300);
        expect(first.totalBalanceReceivable).toBe(1300);
        expect(first.activePipeline).toMatchObject({ totalValue: 3000, advancePaid: 0, remainingBalance: 3000 });

        await Order.updateOne({ _id: order._id }, { $set: { 'deliveries.0.date': new Date('2026-01-10') } });
        await deliver(order, [2]).expect(200);
        expect((await summary('?startDate=2026-01-01&endDate=2026-01-31')).totalRevenue).toBe(4300);
        expect((await summary()).totalRevenue).toBe(7300);
    });

    test('an order delivered before this feature keeps its numbers', async () => {
        const { head, order } = await ahmedOrder();
        await Order.collection.updateOne({ _id: new mongoose.Types.ObjectId(order._id) }, {
            $set: { orderStatus: 'Delivered', deliveredAt: new Date() }, $unset: { deliveries: '', dueAmount: '' }
        });
        const statement = await khata(head._id);
        expect(statement.khataBalance).toBe(4300);
        expect(statement.entries.filter((e) => e.type === 'delivery')).toHaveLength(1);
        expect((await summary()).totalRevenue).toBe(7300);
    });

    test('linking keeps old khata with the person; leaving needs a free phone number', async () => {
        const head = await makeCustomer('Ahmed');
        const bilal = await makeCustomer('Bilal');
        const old = await book(bilal._id, [suit(1500)]);
        await deliver(old, [0]).expect(200);

        await call('post', `/customer/${head._id}/family/link`, { customerId: bilal._id, relation: 'Son' }).expect(200);
        await call('post', `/customer/${head._id}/family/link`, { customerId: bilal._id }).expect(400);
        expect((await khata(bilal._id)).khataBalance).toBe(1500);
        expect((await khata(head._id)).khataBalance).toBe(0);

        const ali = await addMember(head._id, 'Ali');
        await call('post', `/customer/${ali._id}/family/independent`, {}).expect(400);
        await call('post', `/customer/${ali._id}/family/independent`, { phone: head.phone }).expect(400);
        const free = (await call('post', `/customer/${ali._id}/family/independent`, { phone: phone() }).expect(200)).body;
        expect(free.familyHead).toBeNull();
        await book(ali._id, [suit(1000)]);
    });

    test('changing the head can move the whole khata or leave it', async () => {
        const { head, ali, hamza, order } = await ahmedOrder();
        await deliver(order, [0, 1]).expect(200);
        const url = `/customer/${head._id}/family/change-head`;
        await call('post', url, { newHeadId: ali._id, phone: head.phone }).expect(400);

        const family = (await call('post', url, { newHeadId: ali._id, phone: head.phone, moveAccount: true, oldHeadRelation: 'Father' }).expect(200)).body;
        expect(family.head.name).toBe('Ali');
        expect(family.members.map((m) => m.name).sort()).toEqual(['Ahmed', 'Hamza']);
        expect((await khata(ali._id)).khataBalance).toBe(1300);
        expect((await khata(head._id)).khataBalance).toBe(0);
        expect((await deliver(order, [2]).expect(200)).body.account.khataBalance).toBe(4300);

        await call('post', `/customer/${ali._id}/family/change-head`, { newHeadId: hamza._id, phone: phone(), moveAccount: false }).expect(200);
        expect((await khata(ali._id)).khataBalance).toBe(4300);
        expect((await khata(hamza._id)).khataBalance).toBe(0);
    });
});
