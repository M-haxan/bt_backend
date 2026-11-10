'use strict';
const path = require('path');
const dotenv = require('dotenv');
const mongoose = require('mongoose');

dotenv.config({ path: path.join(__dirname, '../.env') });

const connectDB = require('../config/db');
const Customer = require('../models/Customer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const AuditLog = require('../models/AuditLog');
const { runInTransaction } = require('../utils/withTransaction');
const { round2, EPS, computeState } = require('../services/accountingCore');
const { recalculateCustomer, createPayments, toCoreOrder } = require('../services/accountingService');
const { legacyNet } = require('./phase1-reconcile-report');

const migrateCustomer = async ({ customerId, legacyMode = 'keep-old', isDryRun = true, session = null }) => {
    let custQ = Customer.findById(customerId);
    if (session) custQ = custQ.session(session);
    const customer = await custQ;
    if (!customer) {
        throw new Error(`Customer ${customerId} not found`);
    }

    if (customer.migratedPhase1) {
        return { skipped: true, customerId, reason: 'Already migrated' };
    }

    let ordersQ = Order.find({ customer: customerId }).sort({ createdAt: 1 });
    if (session) ordersQ = ordersQ.session(session);
    const orders = await ordersQ;

    const oldKhata = round2(customer.khataBalance || 0);
    const paymentEntries = [];
    const flags = [];

    // 1. Process orders and plan payments
    const orderUpdates = [];
    for (const order of orders) {
        const netAmount = legacyNet(order);
        let deliveredAt = order.deliveredAt;
        if (!deliveredAt && order.orderStatus === 'Delivered') {
            deliveredAt = order.receivedAtDelivery?.date || order.updatedAt || order.createdAt;
        }

        const isDeliveredOrCancelled = order.orderStatus === 'Delivered' || order.orderStatus === 'Cancelled';
        const adj = order.previousKhataAdjusted || { type: 'none', amount: 0 };

        const updateData = {
            netAmount,
            deliveredAt: deliveredAt ? new Date(deliveredAt) : null,
            migratedPhase1: true
        };

        if (!isDeliveredOrCancelled) {
            updateData.legacyKhataAdjusted = {
                type: adj.type || 'none',
                amount: adj.amount || 0
            };
            updateData.previousKhataAdjusted = { type: 'none', amount: 0 };
            updateData.totalAmount = netAmount;
        }

        orderUpdates.push({ order, updateData });

        // Planning payments for this order
        let paidOnOrderSoFar = 0;

        // Step A: deducted_advance if non-cancelled
        if (order.orderStatus !== 'Cancelled' && adj.type === 'deducted_advance' && adj.amount > 0) {
            const adjAmt = round2(adj.amount);
            const applied = Math.min(adjAmt, round2(netAmount - paidOnOrderSoFar));
            if (applied > 0) {
                paymentEntries.push({
                    customer: customer._id,
                    order: order._id,
                    kind: 'credit_applied',
                    applyTo: 'order',
                    amount: applied,
                    method: 'Credit',
                    source: 'migration',
                    date: order.createdAt || new Date(),
                    note: `Migration credit applied from advance adjustment (#BT-${order.orderNumber})`
                });
                paidOnOrderSoFar = round2(paidOnOrderSoFar + applied);
            }
        }

        // Step B: advancePaid
        const adv = round2(order.advancePaid || 0);
        if (adv > 0) {
            if (order.orderStatus === 'Cancelled') {
                flags.push(`CANCELLED_WITH_ADVANCE_ORDER_#${order.orderNumber}`);
                paymentEntries.push({
                    customer: customer._id,
                    order: order._id,
                    kind: 'receipt',
                    applyTo: 'order',
                    amount: adv,
                    method: 'Cash',
                    source: 'migration',
                    date: order.createdAt || new Date(),
                    note: `Migration advance on cancelled order #BT-${order.orderNumber}`
                });
            } else {
                const remainingBill = Math.max(0, round2(netAmount - paidOnOrderSoFar));
                const toOrder = Math.min(adv, remainingBill);
                const toCredit = round2(adv - toOrder);

                if (toOrder > 0) {
                    paymentEntries.push({
                        customer: customer._id,
                        order: order._id,
                        kind: 'receipt',
                        applyTo: 'order',
                        amount: toOrder,
                        method: 'Cash',
                        source: 'migration',
                        date: order.createdAt || new Date(),
                        note: `Migration advance for order #BT-${order.orderNumber}`
                    });
                    paidOnOrderSoFar = round2(paidOnOrderSoFar + toOrder);
                }
                if (toCredit > 0) {
                    paymentEntries.push({
                        customer: customer._id,
                        order: null,
                        kind: 'receipt',
                        applyTo: 'credit',
                        amount: toCredit,
                        method: 'Cash',
                        source: 'migration',
                        date: order.createdAt || new Date(),
                        note: `Migration excess advance to credit from order #BT-${order.orderNumber}`
                    });
                }
            }
        }

        // Step C: Delivery payment
        const delivAmt = round2(order.receivedAtDelivery?.amount || 0);
        if (order.orderStatus === 'Delivered' && delivAmt > 0) {
            const remainingBill = Math.max(0, round2(netAmount - paidOnOrderSoFar));
            const toOrder = Math.min(delivAmt, remainingBill);
            const toCredit = round2(delivAmt - toOrder);

            const dDate = deliveredAt || order.updatedAt || new Date();
            const dMethod = order.receivedAtDelivery?.paymentMethod || 'Cash';

            if (toOrder > 0) {
                paymentEntries.push({
                    customer: customer._id,
                    order: order._id,
                    kind: 'receipt',
                    applyTo: 'order',
                    amount: toOrder,
                    method: dMethod,
                    source: 'migration',
                    date: dDate,
                    note: `Migration delivery payment for order #BT-${order.orderNumber}`
                });
                paidOnOrderSoFar = round2(paidOnOrderSoFar + toOrder);
            }
            if (toCredit > 0) {
                paymentEntries.push({
                    customer: customer._id,
                    order: null,
                    kind: 'receipt',
                    applyTo: 'credit',
                    amount: toCredit,
                    method: dMethod,
                    source: 'migration',
                    date: dDate,
                    note: `Migration excess delivery to credit from order #BT-${order.orderNumber}`
                });
            }
        }
    }

    // 2. Compute legacy balance
    const coreOrders = orders.map((o) => {
        const upd = orderUpdates.find((u) => String(u.order._id) === String(o._id));
        return {
            _id: String(o._id),
            netAmount: upd ? upd.updateData.netAmount : legacyNet(o),
            status: o.orderStatus,
            deliveredAt: upd?.updateData.deliveredAt || o.deliveredAt || null
        };
    });

    const previewStateWithZero = computeState({
        customer: { legacyBalance: 0 },
        orders: coreOrders,
        payments: paymentEntries
    });

    let legacyBalance = 0;
    if (legacyMode === 'keep-old') {
        legacyBalance = round2(oldKhata - previewStateWithZero.khataBalance);
    } else {
        legacyBalance = 0;
    }

    const finalPreviewState = computeState({
        customer: { legacyBalance },
        orders: coreOrders,
        payments: paymentEntries
    });

    if (legacyMode === 'keep-old' && Math.abs(finalPreviewState.khataBalance - oldKhata) > EPS) {
        throw new Error(
            `Migration assertion failed for customer ${customerId}: new khata (${finalPreviewState.khataBalance}) != old khata (${oldKhata})`
        );
    }

    if (isDryRun) {
        return {
            dryRun: true,
            customerId: String(customer._id),
            name: customer.name,
            phone: customer.phone,
            oldKhata,
            newKhata: finalPreviewState.khataBalance,
            legacyBalance,
            paymentsCount: paymentEntries.length,
            flags: flags.join(';')
        };
    }

    // APPLY: Real DB writes inside transaction
    // Write orders
    for (const item of orderUpdates) {
        Object.assign(item.order, item.updateData);
        await item.order.save({ session });
    }

    // Create payments
    await createPayments(paymentEntries, { user: { role: 'admin', name: 'Migration' } }, session);

    // Update customer legacyBalance and mark migrated
    customer.legacyBalance = legacyBalance;
    customer.migratedPhase1 = true;
    await customer.save({ session });

    // Recalculate customer cached values
    const finalState = await recalculateCustomer(customer._id, session);

    // Audit log
    await AuditLog.create(
        [
            {
                action: 'migration.phase1',
                entityType: 'Customer',
                entityId: customer._id,
                customer: customer._id,
                before: { khataBalance: oldKhata, migratedPhase1: false },
                after: {
                    khataBalance: finalState.khataBalance,
                    duesBalance: finalState.dues,
                    creditBalance: finalState.credit,
                    legacyBalance,
                    migratedPhase1: true,
                    paymentsCount: paymentEntries.length
                },
                reason: `Phase 1 migration (legacyMode=${legacyMode})`,
                by: { userType: 'admin', name: 'Migration' }
            }
        ],
        { session, ordered: true }
    );

    return {
        customerId: String(customer._id),
        name: customer.name,
        phone: customer.phone,
        oldKhata,
        newKhata: finalState.khataBalance,
        legacyBalance,
        paymentsCount: paymentEntries.length,
        flags: flags.join(';')
    };
};

const runMigration = async () => {
    const args = process.argv.slice(2);
    const isApply = args.includes('--apply');
    const hasBackup = args.includes('--i-have-a-backup');
    const isDryRun = !isApply || !hasBackup;

    let legacyMode = 'keep-old';
    const legacyArg = args.find((a) => a.startsWith('--legacy='));
    if (legacyArg) {
        legacyMode = legacyArg.split('=')[1];
    }

    let customerArg = null;
    const custArg = args.find((a) => a.startsWith('--customer='));
    if (custArg) {
        customerArg = custArg.split('=')[1];
    }

    if (isApply && !hasBackup) {
        console.error('ERROR: --apply specified without --i-have-a-backup. Migration aborted for safety.');
        process.exit(1);
    }

    await connectDB();
    console.log(`\nStarting Phase 1 Migration [Mode: ${isDryRun ? 'DRY-RUN (No writes)' : 'APPLY (Live writes)'}] [Legacy: ${legacyMode}]`);

    const query = { migratedPhase1: { $ne: true } };
    if (customerArg) {
        query._id = customerArg;
    }

    const customers = await Customer.find(query).select('_id name phone khataBalance migratedPhase1').lean();
    console.log(`Found ${customers.length} customer(s) to process.\n`);

    let processedCount = 0;
    let skippedCount = 0;
    let totalOldKhata = 0;
    let totalNewKhata = 0;
    let totalPaymentsCreated = 0;

    for (const cust of customers) {
        try {
            let res;
            if (isDryRun) {
                res = await migrateCustomer({ customerId: cust._id, legacyMode, isDryRun: true });
            } else {
                res = await runInTransaction(async (session) => {
                    return migrateCustomer({ customerId: cust._id, legacyMode, isDryRun: false, session });
                });
            }

            if (res.skipped) {
                skippedCount++;
                continue;
            }

            processedCount++;
            totalOldKhata = round2(totalOldKhata + res.oldKhata);
            totalNewKhata = round2(totalNewKhata + res.newKhata);
            totalPaymentsCreated += res.paymentsCount;

            console.log(
                `Customer ${res.customerId} (${res.name}): old=${res.oldKhata}, new=${res.newKhata}, legacyBal=${res.legacyBalance}, payments=${res.paymentsCount} ${res.flags ? `[${res.flags}]` : ''}`
            );
        } catch (err) {
            console.error(`ERROR migrating customer ${cust._id} (${cust.name}):`, err.message);
            if (!isDryRun) {
                console.error('Transaction rolled back for this customer.');
            }
        }
    }

    console.log('\n================ PHASE 1 MIGRATION SUMMARY ================');
    console.log(`Execution Mode:         ${isDryRun ? 'DRY-RUN' : 'LIVE APPLIED'}`);
    console.log(`Customers processed:    ${processedCount}`);
    console.log(`Customers skipped:      ${skippedCount}`);
    console.log(`Total old khata sum:    Rs ${totalOldKhata}`);
    console.log(`Total new khata sum:    Rs ${totalNewKhata}`);
    console.log(`Total payments created: ${totalPaymentsCreated}`);
    console.log('===========================================================\n');

    await mongoose.connection.close();
};

if (require.main === module) {
    runMigration().catch((err) => {
        console.error('Migration failed:', err);
        process.exit(1);
    });
}

module.exports = { migrateCustomer, runMigration };

