'use strict';
process.env.JWT_SECRET = 'test-jwt-secret-lists';
process.env.NODE_ENV = 'test';

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const app = require('../server');
const User = require('../models/User');
const Worker = require('../models/Worker');
const Session = require('../models/Session');
const Order = require('../models/Order');
const Customer = require('../models/Customer');
const { addDays } = require('../services/capacityCore');
const { todayKey } = require('../services/capacityService');

describe('Lists that must stay small and correct', () => {
    let replSet, admin, karigar, worker, customer;
    const login = async (user, userModel, role) => {
        const session = await Session.create({ user: user._id, userModel, refreshTokenHash: String(user._id), expiresAt: new Date(Date.now() + 3600000) });
        const token = jwt.sign({ id: user._id, role, sid: session._id, tv: user.tokenVersion || 0 }, process.env.JWT_SECRET);
        return (path) => request(app).get(`/api${path}`).set('Authorization', `Bearer ${token}`);
    };

    beforeAll(async () => {
        replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(replSet.getUri());
        await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
        const user = await User.create({ name: 'Admin', email: 'a@test.com', password: 'Password123', role: 'admin' });
        worker = await Worker.create({ name: 'Karigar', phone: '03001112223', password: 'Password123', perSuitWage: 500, isActive: true, canDeliverOrder: true });
        admin = await login(user, 'User', 'admin');
        karigar = await login(worker, 'Worker', 'worker');
        customer = await Customer.create({ customerNumber: 1001, name: 'Ahmed (Multan)', phone: '03007286277', cnic: '123', measurements: [{ category: 'Kurta', data: { Length: '40' }, history: [{ version: 1, data: { Length: '39' } }] }] });

        let orderNumber = 0;
        const book = (day, statuses, extra = {}) => Order.create({
            orderNumber: ++orderNumber,
            customer: customer._id,
            deliveryDate: day === null ? undefined : `${addDays(todayKey(), day)}T00:00:00Z`,
            suits: statuses.map((stitchingStatus, i) => ({
                suitNumber: `BT-${orderNumber}-${i + 1}`, fabricDetails: 'Cotton', volumeNo: '1', price: 1000, wearer: customer._id, stitchingStatus,
                assignedWorker: stitchingStatus === 'Pending' ? undefined : worker._id
            })),
            netAmount: 1000, balanceAmount: 1000, ...extra
        });
        await book(-1, ['Stitched', 'Assigned']);
        await book(0, ['Pending']);
        await book(1, ['Rework Required'], { orderStatus: 'In Progress' });
        await book(3, ['Submitted for Inspection']);
        await book(4, ['Stitched'], { orderStatus: 'Completed' });
        await book(null, ['Pending']);
        await book(-5, ['Stitched'], { orderStatus: 'Delivered' });
        await book(-5, ['Assigned'], { orderStatus: 'Cancelled' });
    }, 120000);
    afterAll(async () => {
        await mongoose.disconnect();
        await replSet.stop();
    });

    test('dashboard counts open orders by delivery day; delivered and cancelled orders are never overdue', async () => {
        const { body } = await admin('/orders/dashboard?deliveries=overdue').expect(200);
        expect(body.deliveryCounts).toEqual({ overdue: 1, today: 1, in3days: 2, nextWeek: 1, all: 6 });
        expect(body.orders.map((o) => o.orderNumber)).toEqual([1]);
        expect(body.orders[0].customer.phone).toBe('03007286277');
        expect(body.orders[0].suits).toHaveLength(2);
        expect(body.suits).toEqual({ total: 8, cuttingPending: 2, stitching: 1, inspection: 1, rework: 1, ready: 2 });
        expect(body.totalOrders).toBe(8);
    });
    test('dashboard pages through the list and is closed to workers', async () => {
        const { body } = await admin('/orders/dashboard?deliveries=all&page=2&limit=4').expect(200);
        expect(body.orders).toHaveLength(2);
        expect(body.pagination).toEqual({ totalRecords: 6, currentPage: 2, totalPages: 2, pageSize: 4 });
        await karigar('/orders/dashboard').expect(403);
    });
    test('money totals go only to an admin who asks for them', async () => {
        expect((await admin('/orders?page=1').expect(200)).body.financialStats).toBeDefined();
        expect((await admin('/orders?page=1&stats=0').expect(200)).body.financialStats).toBeUndefined();
        expect((await karigar('/orders?page=1').expect(200)).body.financialStats).toBeUndefined();
    });
    test('a search with signs like ( or + works', async () => {
        const { body } = await admin(`/orders?page=1&search=${encodeURIComponent('(Mul')}`).expect(200);
        expect(body.pagination.totalRecords).toBe(8);
        await admin(`/orders?page=1&search=${encodeURIComponent('+92')}`).expect(200);
    });
    test('customer views leave out what the screen does not need', async () => {
        const [contact] = (await admin('/customer?view=contacts').expect(200)).body;
        expect(contact).toMatchObject({ name: 'Ahmed (Multan)', phone: '03007286277' });
        expect(contact.measurements).toBeUndefined();
        const [sizes] = (await admin('/customer?view=sizes').expect(200)).body;
        expect(sizes.measurements[0].data).toEqual({ Length: '40' });
        expect(sizes.measurements[0].history).toBeUndefined();
    });
    test('karigar dashboard sends one page, with the other suits of those orders', async () => {
        const { body } = await karigar('/workers/dashboard?tab=assigned&page=1&limit=1').expect(200);
        expect(body.stats).toMatchObject({ assignedCount: 2, inspectionCount: 1, reworkCount: 1, completedCount: 3 });
        expect(body.suits).toHaveLength(1);
        expect(body.pagination.totalRecords).toBe(2);
        expect(body.orderSuits.every((s) => s.orderId === body.suits[0].orderId)).toBe(true);
        expect(body.suits[0].measurements[0].data).toEqual({ Length: '40' });
    });
});
