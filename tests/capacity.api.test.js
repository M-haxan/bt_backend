'use strict';
process.env.JWT_SECRET = 'test-jwt-secret-capacity';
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
const TailoringService = require('../models/TailoringService');
const { buildPlan, addDays, isDateKey, capacityOn } = require('../services/capacityCore');
const { todayKey } = require('../services/capacityService');

describe('Capacity calculation', () => {
    const settings = { dailySuits: 10, weeklyOff: [], readyDaysBefore: 0, specialDates: [] };
    const today = '2027-02-01'; // Monday
    const plan = (jobs, extra = {}, doneToday = 0) => buildPlan({ settings: { ...settings, ...extra }, today, jobs, doneToday });

    test('a crowded later date also limits the earlier one', () => {
        const p = plan([{ due: '2027-02-05', units: 42 }, { due: '2027-02-06', units: 15 }]);
        expect(p.freeFor('2027-02-05')).toBe(3); // alone it would be 50 - 42 = 8
        expect(p.freeFor('2027-02-06')).toBe(3);
        expect(p.freeFor('2027-02-07')).toBe(13);
        expect(p.nextAvailable('2027-02-05', 5)).toBe('2027-02-07');
    });
    test('changing the capacity changes the answer; existing work can end up over the limit', () => {
        const jobs = [{ due: '2027-02-05', units: 42 }];
        expect(plan(jobs).freeFor('2027-02-05')).toBe(8);
        expect(plan(jobs, { dailySuits: 15 }).freeFor('2027-02-05')).toBe(33);
        const low = plan(jobs, { dailySuits: 8 });
        expect(low.freeFor('2027-02-05')).toBe(0);
        expect(low.overbooked).toEqual({ date: '2027-02-05', units: 2 });
    });
    test('weekly holiday, special dates and ready-before days', () => {
        const s = { weeklyOff: [5], specialDates: [{ from: '2027-02-04', to: '2027-02-05', suitsPerDay: 15 }, { from: '2027-02-08', to: '2027-02-09', suitsPerDay: 0 }] };
        expect(capacityOn({ ...settings, ...s }, '2027-02-05')).toBe(15); // special wins over Friday
        expect(capacityOn({ ...settings, ...s }, '2027-02-12')).toBe(0);
        expect(plan([], s).freeFor('2027-02-05')).toBe(60);
        expect(plan([], s).freeFor('2027-02-09')).toBe(80);
        expect(plan([], { readyDaysBefore: 1 }).freeFor('2027-02-05')).toBe(40);
        // a day off is never suggested
        expect(plan([], s).nextAvailable('2027-02-08', 1)).toBe('2027-02-10');
    });
    test('late suits still take room, and finishing a planned suit does not create extra room', () => {
        expect(plan([{ due: '2027-01-20', units: 4 }]).freeFor('2027-02-01')).toBe(6);
        expect(plan([{ due: '2027-02-02', units: 20 }]).freeFor('2027-02-02')).toBe(0);
        expect(plan([{ due: '2027-02-02', units: 15 }], {}, 5).freeFor('2027-02-02')).toBe(0);
    });
    test('date keys', () => {
        expect(isDateKey('2027-02-30')).toBe(false);
        expect(isDateKey('2027-02-28')).toBe(true);
    });
});

describe('Capacity API', () => {
    let replSet, admin, worker, helper, customer, today;
    const as = (token) => (method, path, body) => request(app)[method](`/api${path}`).set('Authorization', `Bearer ${token}`).send(body);
    const login = async (user, userModel, role) => {
        const session = await Session.create({ user: user._id, userModel, refreshTokenHash: String(user._id), expiresAt: new Date(Date.now() + 3600000) });
        return as(jwt.sign({ id: user._id, role, sid: session._id, tv: user.tokenVersion || 0 }, process.env.JWT_SECRET));
    };
    const suits = (n, serviceType = 'Kurta') => Array.from({ length: n }, () => ({ serviceType, price: serviceType === 'Kurta' ? 1000 : 9000, fabricDetails: 'Cotton', volumeNo: '1' }));
    const book = (who, n, day, type) => who('post', '/orders', { customer, suits: suits(n, type), alterations: [], deliveryDate: addDays(today, day) });
    const settings = (extra = {}) => admin('put', '/capacity/settings', { dailySuits: 2, weeklyOff: [], readyDaysBefore: 0, specialDates: [], ...extra });
    const check = async (day, units = 1, extra = '') => (await admin('get', `/capacity/check?date=${addDays(today, day)}&units=${units}${extra}`).expect(200)).body;

    beforeAll(async () => {
        replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(replSet.getUri());
        await Promise.all(Object.values(mongoose.models).map((m) => m.init()));
        const base = { password: 'Password123', isActive: true };
        admin = await login(await User.create({ name: 'Admin', email: 'a@test.com', password: 'Password123', role: 'admin' }), 'User', 'admin');
        worker = await login(await Worker.create({ ...base, name: 'Booker', phone: '03001111111', email: 'w@test.com', canCreateOrder: true }), 'Worker', 'worker');
        helper = await login(await Worker.create({ ...base, name: 'Helper', phone: '03002222222', email: 'h@test.com' }), 'Worker', 'worker');
        await TailoringService.create([{ serviceName: 'Kurta', price: 1000 }, { serviceName: 'Sherwani', price: 9000, capacityUnits: 4 }]);
        customer = (await admin('post', '/customer', { name: 'Ahmed', phone: '03003333333' }).expect(201)).body._id;
        today = todayKey();
    }, 120000);
    afterAll(async () => { await mongoose.disconnect(); if (replSet) await replSet.stop(); });
    beforeEach(async () => { await Order.deleteMany({}); });

    test('off until the admin sets it', async () => {
        await settings({ dailySuits: 0 }).expect(200);
        await book(worker, 40, 0).expect(201);
        expect((await check(0)).enabled).toBe(false);
    });

    test('only the admin sees or changes the settings; bad values are refused; the public route hides them', async () => {
        await worker('put', '/capacity/settings', { dailySuits: 5 }).expect(403);
        await helper('get', `/capacity/check?date=${today}&units=1`).expect(403);
        await settings({ dailySuits: -1 }).expect(400);
        await settings({ weeklyOff: [9] }).expect(400);
        await settings({ specialDates: [{ from: '2027-03-05', to: '2027-03-01', suitsPerDay: 1 }] }).expect(400);
        await settings({ specialDates: [{ from: '2027-03-01', to: '2027-03-05', suitsPerDay: 1 }, { from: '2027-03-05', to: '2027-03-06', suitsPerDay: 0 }] }).expect(400);
        await settings().expect(200);
        const shop = (await request(app).get('/api/settings/shop').expect(200)).body;
        expect(shop.shopName).toBeTruthy();
        expect(shop.capacity).toBeUndefined();
        // saving the shop profile keeps the capacity
        await admin('put', '/settings/shop', { shopName: 'BT' }).expect(200);
        expect((await admin('get', '/capacity/settings')).body.dailySuits).toBe(2);
    });

    test('a full date stops a worker, not the admin, and new capacity counts at once', async () => {
        await settings().expect(200);
        await book(worker, 6, 2).expect(201); // 3 days x 2
        const refused = await book(worker, 1, 2).expect(400);
        expect(refused.body.message).toContain(addDays(today, 3));
        expect(await check(2)).toMatchObject({ ok: false, free: 0, nextDate: addDays(today, 3) });
        await settings({ dailySuits: 3 }).expect(200);
        expect((await check(2)).free).toBe(3);
        const saved = await settings({ dailySuits: 1 }).expect(200);
        expect(saved.body.overbooked).toEqual({ date: addDays(today, 2), units: 3 });
        await book(admin, 1, 2).expect(201);
    });

    test('garment weight', async () => {
        await settings().expect(200);
        await book(worker, 1, 1, 'Sherwani').expect(201); // 4 units = 2 days
        await book(worker, 1, 1).expect(400);
    });

    test('cancelling frees the date; editing without more work is allowed, more work is not', async () => {
        await settings().expect(200);
        const order = (await book(worker, 4, 1).expect(201)).body;
        const edit = (n, day = 1) => worker('put', `/orders/${order._id}`, {
            suits: [...order.suits.map((s) => ({ ...s, wearer: undefined, fabricDetails: 'Boski' })), ...suits(n)],
            deliveryDate: addDays(today, day)
        });
        await edit(0).expect(200);
        await edit(1).expect(400);
        await edit(0, 0).expect(400); // earlier date
        await edit(0, 5).expect(200); // later date
        await admin('put', `/orders/${order._id}/cancel`, { reason: 'test' }).expect(200);
        expect((await check(1)).free).toBe(4);
    });

    test('two workers cannot both take the last place', async () => {
        await settings().expect(200);
        await book(worker, 1, 0).expect(201);
        const results = await Promise.all([book(worker, 1, 0), book(worker, 1, 0)]);
        expect(results.map((r) => r.status).sort()).toEqual([201, 400]);
    });

    test('calendar and the orders of a day', async () => {
        await settings({ specialDates: [{ label: 'Eid', from: addDays(today, 3), to: addDays(today, 3), suitsPerDay: 0 }] }).expect(200);
        await book(admin, 5, 1).expect(201);
        const cal = (await worker('get', `/capacity/calendar?from=${addDays(today, -1)}&to=${addDays(today, 5)}`).expect(200)).body;
        expect(cal.days.map((d) => d.status)).toEqual(['past', 'full', 'full', 'limited', 'limited', 'available', 'available']);
        expect(cal.days[2]).toMatchObject({ due: 5, free: 0, over: 1 });
        expect(cal.days[4].closed).toBe(true);
        const day = (await worker('get', `/capacity/day?date=${addDays(today, 1)}`).expect(200)).body;
        expect(day.due).toHaveLength(1);
        expect(day.due[0]).toMatchObject({ customerName: 'Ahmed', suits: 5, toStitch: 5 });
        expect(day.room).toEqual({ capacity: 4, used: 5, free: 0, heldForLater: 0 });
        // the later day shows whose work takes its room
        const later = (await worker('get', `/capacity/day?date=${addDays(today, 4)}`).expect(200)).body;
        expect(later.due).toEqual([]);
        expect(later.room).toEqual({ capacity: 8, used: 5, free: 3, heldForLater: 0 });
        expect(later.others).toMatchObject([{ customerName: 'Ahmed', due: addDays(today, 1), late: false, toStitch: 5 }]);
        await admin('get', '/capacity/calendar?from=x&to=y').expect(400);
    });

    test('late orders are shown under today, and a crowded later date is explained', async () => {
        await settings({ dailySuits: 6 }).expect(200);
        await book(admin, 4, -3).expect(201);
        const day = async (n) => (await admin('get', `/capacity/day?date=${addDays(today, n)}`).expect(200)).body;
        expect(await day(0)).toMatchObject({ due: [], room: { capacity: 6, used: 4, free: 2 }, others: [{ late: true, toStitch: 4 }] });
        expect((await day(1)).room.free).toBe(8);
        expect((await day(2)).room.free).toBe(14);
        await book(admin, 13, 2).expect(201);
        expect((await day(1)).room).toEqual({ capacity: 12, used: 4, free: 1, heldForLater: 7 });
        expect((await day(-3)).room).toBeNull();
    });

    test('a stitched suit no longer counts as work', async () => {
        await settings().expect(200);
        const order = (await book(admin, 2, 0).expect(201)).body;
        const id = order.suits[0]._id;
        await Order.updateOne({ _id: order._id, 'suits._id': id }, { $set: { 'suits.$.stitching.isSelf': true } });
        await admin('put', `/workers/suits/${order._id}/${id}/approve`, {}).expect(200);
        const day = (await admin('get', `/capacity/day?date=${today}`)).body;
        expect(day.due[0].toStitch).toBe(1);
        expect(day.finishedToday).toMatchObject([{ customerName: 'Ahmed', suits: 1 }]);
        expect(day.room).toMatchObject({ capacity: 2, used: 2, free: 0 });
        expect((await check(0)).free).toBe(0); // one done today + one left = today's 2
        expect((await check(1)).free).toBe(2);
    });
});
