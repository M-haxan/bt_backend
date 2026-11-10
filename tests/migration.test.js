'use strict';
const mongoose = require('mongoose');
const { MongoMemoryReplSet } = require('mongodb-memory-server');
const Customer = require('../models/Customer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { migrateCustomer } = require('../scripts/phase1-migrate');

describe('Phase 1 Migration Tests', () => {
    let replSet;

    beforeAll(async () => {
        replSet = await MongoMemoryReplSet.create({ replSet: { count: 1 } });
        await mongoose.connect(replSet.getUri());
    }, 60000);

    afterAll(async () => {
        await mongoose.disconnect();
        if (replSet) await replSet.stop();
    });

    beforeEach(async () => {
        await Customer.deleteMany({});
        await Order.deleteMany({});
        await Payment.deleteMany({});
    });

    test('reproduces K1 and tests dry-run and apply migration with keep-old', async () => {
        // Seed old customer with khataBalance = 1000
        const customer = await Customer.create({
            customerNumber: 101,
            name: 'K1 Customer',
            phone: '03001234567',
            khataBalance: 1000
        });

        // Seed old delivered order with subtotal 2000, added_due 1000, advance 500, receivedAtDelivery 2500
        const order = await Order.create({
            orderNumber: 201,
            customer: customer._id,
            subtotal: 2000,
            discountPercent: 0,
            discountAmount: 0,
            totalAmount: 3000,
            advancePaid: 500,
            balanceAmount: 0,
            orderStatus: 'Delivered',
            receivedAtDelivery: {
                amount: 2500,
                date: new Date('2026-01-02'),
                paymentMethod: 'Cash'
            },
            previousKhataAdjusted: {
                type: 'added_due',
                amount: 1000
            },
            suits: [
                {
                    fabricDetails: 'Cotton',
                    volumeNo: 'Vol 1',
                    price: 2000
                }
            ]
        });

        // (e) Dry-run writes nothing
        const dryRes = await migrateCustomer({ customerId: customer._id, isDryRun: true });
        expect(dryRes.dryRun).toBe(true);
        expect(dryRes.oldKhata).toBe(1000);
        expect(dryRes.newKhata).toBe(1000);

        const custAfterDry = await Customer.findById(customer._id);
        expect(custAfterDry.migratedPhase1).toBe(false);
        const paymentsAfterDry = await Payment.find({ customer: customer._id });
        expect(paymentsAfterDry.length).toBe(0);

        // Run live migration
        const session = await mongoose.startSession();
        let applyRes;
        await session.withTransaction(async () => {
            applyRes = await migrateCustomer({ customerId: customer._id, legacyMode: 'keep-old', isDryRun: false, session });
        });
        await session.endSession();

        // (a) Customer khata is unchanged to the paisa
        const migratedCust = await Customer.findById(customer._id);
        expect(migratedCust.khataBalance).toBe(1000);
        expect(migratedCust.migratedPhase1).toBe(true);

        // (b) Per-order balances equal netAmount - paid
        const migratedOrder = await Order.findById(order._id);
        expect(migratedOrder.netAmount).toBe(2000);
        expect(migratedOrder.paidAmount).toBe(2000); // capped at netAmount 2000!
        expect(migratedOrder.balanceAmount).toBe(0);
        expect(migratedOrder.migratedPhase1).toBe(true);

        // (c) legacyBalance is the difference
        // Order had netAmount 2000, advance 500 (to order) + deliv 1500 (to order) + 1000 excess (to credit).
        // Since credit = 1000, dues = 0, khata without legacyBalance would be -1000.
        // Old khata was 1000. So legacyBalance = 1000 - (-1000) = 2000.
        // final khata = 0 dues - 1000 credit + 2000 legacy = 1000.
        expect(migratedCust.legacyBalance).toBe(applyRes.legacyBalance);
        expect(migratedCust.khataBalance).toBe(1000);

        // (d) Running it twice changes nothing (idempotent)
        const secondRun = await migrateCustomer({ customerId: customer._id, isDryRun: false });
        expect(secondRun.skipped).toBe(true);
    }, 60000);
});

