'use strict';
process.env.JWT_SECRET = 'test-jwt-secret-session';
process.env.NODE_ENV = 'development'; // cookies without https

const mongoose = require('mongoose');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { MongoMemoryReplSet } = require('mongodb-memory-server');

const app = require('../server');
const User = require('../models/User');
const Worker = require('../models/Worker');
const Session = require('../models/Session');

describe('Admin and karigar logged in in the same browser', () => {
    let replSet;
    let browser; // keeps cookies like a real one
    let admin;
    let worker;

    const adminLogin = () => browser.post('/api/auth/login').send({ email: 'admin@test.com', password: 'Password123' }).expect(200);
    const workerLogin = () => browser.post('/api/auth/worker-login').send({ phone: '03001112223', password: 'Password123' }).expect(200);
    const refresh = (role) => browser.post('/api/auth/refresh').send({ role });
    const idOf = (res) => jwt.decode(res.body.token).id;

    beforeAll(async () => {
        replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(replSet.getUri());
        admin = await User.create({ name: 'Admin', email: 'admin@test.com', password: 'Password123', role: 'admin' });
        worker = await Worker.create({ name: 'Karigar', phone: '03001112223', password: 'Password123', perSuitWage: 500 });
    }, 120000);
    afterAll(async () => {
        await mongoose.disconnect();
        if (replSet) await replSet.stop();
    });
    beforeEach(async () => {
        await Session.deleteMany({});
        browser = request.agent(app);
    });

    test('each side renews its own login, whoever logged in last', async () => {
        await adminLogin();
        await workerLogin();
        for (let i = 0; i < 2; i++) {
            const renewed = await refresh('admin').expect(200);
            expect(idOf(renewed)).toBe(String(admin._id));
            await browser.get('/api/orders/dashboard').set('Authorization', `Bearer ${renewed.body.token}`).expect(200);
            expect(idOf(await refresh('worker').expect(200))).toBe(String(worker._id));
        }
    });

    test('logging out of one side leaves the other logged in', async () => {
        await adminLogin();
        await workerLogin();
        await browser.post('/api/auth/logout').send({ role: 'worker' }).expect(200);
        await refresh('worker').expect(401);
        await refresh('admin').expect(200);
    });

    test('a karigar login never renews the admin panel', async () => {
        await workerLogin();
        await refresh('admin').expect(401);
        await refresh('worker').expect(200); // and is not harmed by the attempt
    });

    test('a karigar who logged in before the update stays logged in', async () => {
        const res = await workerLogin();
        const token = /workerRefreshToken=([^;]+)/.exec(res.headers['set-cookie'].join(';'))[1];
        const old = () => request(app).post('/api/auth/refresh').set('Cookie', `refreshToken=${token}`);
        await old().send({ role: 'admin' }).expect(401);
        const renewed = await old().send({ role: 'worker' }).expect(200);
        expect(idOf(renewed)).toBe(String(worker._id));
        expect(renewed.headers['set-cookie'].join(';')).toContain('workerRefreshToken=');
    });
});
