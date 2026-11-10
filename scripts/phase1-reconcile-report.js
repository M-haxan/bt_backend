'use strict';
const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');
const mongoose = require('mongoose');

dotenv.config({ path: path.join(__dirname, '../.env') });

const connectDB = require('../config/db');
const Customer = require('../models/Customer');
const Order = require('../models/Order');
const CustomerLedger = require('../models/CustomerLedger');

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;

const legacyNet = (order) => {
    const adj = order.previousKhataAdjusted || { type: 'none', amount: 0 };
    if (Number.isFinite(order.subtotal) && order.subtotal > 0) {
        return round2(order.subtotal - (order.discountAmount || 0));
    }
    if (adj.type === 'added_due') {
        return round2((order.totalAmount || 0) - (adj.amount || 0));
    }
    if (adj.type === 'deducted_advance') {
        return round2((order.totalAmount || 0) + (adj.amount || 0));
    }
    return round2(order.totalAmount || 0);
};

const runReport = async () => {
    await connectDB();
    console.log('Connected to database. Generating Phase 1 reconciliation report (READ-ONLY)...');

    const customers = await Customer.find().lean();
    const orders = await Order.find().lean();

    // Map orders by customer
    const ordersByCustomer = new Map();
    orders.forEach((o) => {
        const cId = String(o.customer);
        if (!ordersByCustomer.has(cId)) ordersByCustomer.set(cId, []);
        ordersByCustomer.get(cId).push(o);
    });

    // Check duplicate phones
    const phoneCounts = new Map();
    customers.forEach((c) => {
        const p = String(c.phone || '').trim();
        if (p) phoneCounts.set(p, (phoneCounts.get(p) || 0) + 1);
    });

    const rows = [];
    let totalStoredKhata = 0;
    let totalImpliedDues = 0;
    let totalImpliedCredit = 0;
    let customersWithFlags = 0;

    for (const cust of customers) {
        const cId = String(cust._id);
        const custOrders = ordersByCustomer.get(cId) || [];
        const storedKhata = round2(cust.khataBalance || 0);

        const lastLedger = await CustomerLedger.findOne({ customer: cust._id })
            .sort({ date: -1, createdAt: -1 })
            .lean();
        const lastLedgerRunningBalance = lastLedger ? round2(lastLedger.runningBalance) : '';

        let ordersImpliedDues = 0;
        let ordersImpliedCredit = 0;
        const flags = [];

        const phone = String(cust.phone || '').trim();
        if (phone && (phoneCounts.get(phone) || 0) > 1) {
            flags.push('DUPLICATE_PHONE');
        }

        custOrders.forEach((o) => {
            const net = legacyNet(o);
            const adv = round2(o.advancePaid || 0);
            const deliveryAmt = round2(o.receivedAtDelivery?.amount || 0);
            const adj = o.previousKhataAdjusted || { type: 'none', amount: 0 };
            const adjCredit = o.orderStatus !== 'Cancelled' && adj.type === 'deducted_advance' ? round2(adj.amount || 0) : 0;

            if (adj.type === 'added_due' && adj.amount > 0) {
                if (!flags.includes('HAS_ADDED_DUE_ORDERS')) flags.push('HAS_ADDED_DUE_ORDERS');
            }
            if (adj.type === 'deducted_advance' && adj.amount > 0) {
                if (!flags.includes('HAS_DEDUCTED_ADVANCE_ORDERS')) flags.push('HAS_DEDUCTED_ADVANCE_ORDERS');
            }
            if (o.orderStatus === 'Cancelled' && adv > 0) {
                if (!flags.includes('HAS_CANCELLED_WITH_ADVANCE')) flags.push('HAS_CANCELLED_WITH_ADVANCE');
                ordersImpliedCredit = round2(ordersImpliedCredit + adv);
            }
            if (!Number.isFinite(o.subtotal) || o.subtotal <= 0) {
                if (!flags.includes('ORDER_MISSING_SUBTOTAL')) flags.push('ORDER_MISSING_SUBTOTAL');
            }
            if (o.orderStatus === 'Delivered' && !o.deliveredAt && !o.receivedAtDelivery?.date) {
                if (!flags.includes('DELIVERED_WITHOUT_DATE')) flags.push('DELIVERED_WITHOUT_DATE');
            }

            if (o.orderStatus === 'Delivered') {
                const paid = round2(adv + deliveryAmt + adjCredit);
                if (net > paid) {
                    ordersImpliedDues = round2(ordersImpliedDues + (net - paid));
                } else if (paid > net) {
                    ordersImpliedCredit = round2(ordersImpliedCredit + (paid - net));
                }
            }
        });

        const difference = round2(storedKhata - (ordersImpliedDues - ordersImpliedCredit));
        if (flags.length > 0) customersWithFlags++;

        totalStoredKhata = round2(totalStoredKhata + storedKhata);
        totalImpliedDues = round2(totalImpliedDues + ordersImpliedDues);
        totalImpliedCredit = round2(totalImpliedCredit + ordersImpliedCredit);

        rows.push({
            customerId: cId,
            name: (cust.name || '').replace(/,/g, ' '),
            phone: cust.phone || '',
            storedKhata,
            lastLedgerRunningBalance,
            ordersImpliedDues,
            ordersImpliedCredit,
            difference,
            flags: flags.join(';')
        });
    }

    const reportsDir = path.join(__dirname, '../reports');
    if (!fs.existsSync(reportsDir)) {
        fs.mkdirSync(reportsDir, { recursive: true });
    }

    const dateStr = new Date().toISOString().split('T')[0];
    const csvPath = path.join(reportsDir, `phase1-reconcile-${dateStr}.csv`);

    const csvHeader = 'customerId,name,phone,storedKhata,lastLedgerRunningBalance,ordersImpliedDues,ordersImpliedCredit,difference,flags\n';
    const csvContent = rows
        .map((r) => `${r.customerId},"${r.name}","${r.phone}",${r.storedKhata},${r.lastLedgerRunningBalance},${r.ordersImpliedDues},${r.ordersImpliedCredit},${r.difference},"${r.flags}"`)
        .join('\n');

    fs.writeFileSync(csvPath, csvHeader + csvContent, 'utf8');

    console.log('\n================ PHASE 1 RECONCILIATION SUMMARY ================');
    console.log(`Report generated: ${csvPath}`);
    console.log(`Total customers scanned: ${customers.length}`);
    console.log(`Total stored khata balance: Rs ${totalStoredKhata}`);
    console.log(`Total orders implied dues:  Rs ${totalImpliedDues}`);
    console.log(`Total orders implied credit:Rs ${totalImpliedCredit}`);
    console.log(`Net discrepancy:           Rs ${round2(totalStoredKhata - (totalImpliedDues - totalImpliedCredit))}`);
    console.log(`Customers with warning flags: ${customersWithFlags}`);
    console.log('=================================================================\n');

    await mongoose.connection.close();
};

if (require.main === module) {
    runReport().catch((err) => {
        console.error('Reconciliation report failed:', err);
        process.exit(1);
    });
}

module.exports = { legacyNet, runReport };

