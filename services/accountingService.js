'use strict';
const mongoose = require('mongoose');
const Customer = require('../models/Customer');
const Order = require('../models/Order');
const Payment = require('../models/Payment');
const { nextSeq } = require('../models/Counter');
const IdempotencyKey = require('../models/IdempotencyKey');
const httpError = require('../utils/httpError');
const { round2, EPS, computeState, allocateDues, buildStatement } = require('./accountingCore');

const toCoreOrder = (orderDoc) => {
    const netAmount = orderDoc.netAmount != null
        ? Number(orderDoc.netAmount)
        : round2(Number(orderDoc.subtotal || 0) - Number(orderDoc.discountAmount || 0));
    
    let deliveredAt = orderDoc.deliveredAt;
    if (!deliveredAt && orderDoc.orderStatus === 'Delivered') {
        deliveredAt = orderDoc.receivedAtDelivery?.date || orderDoc.updatedAt || orderDoc.createdAt;
    }

    // One statement line per wearer per hand-over, so the head's khata shows whose suit each amount is for
    const deliveries = [];
    (orderDoc.deliveries || []).forEach((d) => {
        const byWearer = new Map();
        (d.items || []).forEach((it) => {
            const name = it.wearerName || 'Customer';
            const key = String(it.wearer || name);
            const line = byWearer.get(key) || { name, date: new Date(d.date), amount: 0, labels: [] };
            line.amount = round2(line.amount + it.amount);
            line.labels.push(it.label);
            byWearer.set(key, line);
        });
        byWearer.forEach(({ labels, name, ...line }) => deliveries.push({ ...line, label: `${name} (${labels.join(', ')})` }));
    });

    return {
        _id: String(orderDoc._id),
        deliveries,
        netAmount: round2(netAmount),
        status: orderDoc.orderStatus,
        deliveredAt: deliveredAt ? new Date(deliveredAt) : null
    };
};

const loadAccountData = async (customerId, session = null) => {
    let custQuery = Customer.findById(customerId);
    if (session) custQuery = custQuery.session(session);
    const customer = await custQuery.lean();
    if (!customer) {
        throw httpError(404, 'Customer not found');
    }

    let ordersQuery = Order.find({ customer: customerId }).sort({ bookingDate: -1, createdAt: -1 });
    if (session) ordersQuery = ordersQuery.session(session);
    const rawOrders = await ordersQuery.lean();

    let paymentsQuery = Payment.find({ customer: customerId }).sort({ seq: 1 });
    if (session) paymentsQuery = paymentsQuery.session(session);
    const payments = await paymentsQuery.lean();

    return {
        customer,
        rawOrders,
        orders: rawOrders.map(toCoreOrder),
        payments
    };
};

const recalculateCustomer = async (customerId, session = null) => {
    const { customer, rawOrders, orders, payments } = await loadAccountData(customerId, session);
    const state = computeState({ customer, orders, payments });

    // Always update customer document to lock it in concurrent transactions
    const custUpdateQuery = Customer.updateOne(
        { _id: customerId },
        {
            $set: {
                khataBalance: state.khataBalance,
                duesBalance: state.dues,
                creditBalance: state.credit
            }
        }
    );
    if (session) custUpdateQuery.session(session);
    await custUpdateQuery;

    // Calculate advancePaid per order from active receipts with source booking/advance
    const advancePaidByOrder = new Map();
    payments.forEach((p) => {
        if (p.status !== 'voided' && p.order && p.kind === 'receipt' && (p.source === 'booking' || p.source === 'advance')) {
            const ordId = String(p.order);
            advancePaidByOrder.set(ordId, round2((advancePaidByOrder.get(ordId) || 0) + Number(p.amount)));
        }
    });

    const bulkOps = [];
    state.orders.forEach((stOrder) => {
        const raw = rawOrders.find((o) => String(o._id) === stOrder.orderId);
        const newAdvance = round2(advancePaidByOrder.get(stOrder.orderId) || 0);

        if (
            !raw ||
            raw.paidAmount !== stOrder.paidAmount ||
            raw.balanceAmount !== stOrder.balanceAmount ||
            raw.dueAmount !== stOrder.dueAmount ||
            raw.advancePaid !== newAdvance
        ) {
            bulkOps.push({
                updateOne: {
                    filter: { _id: stOrder.orderId },
                    update: {
                        $set: {
                            paidAmount: stOrder.paidAmount,
                            balanceAmount: stOrder.balanceAmount,
                            dueAmount: stOrder.dueAmount,
                            advancePaid: newAdvance
                        }
                    }
                }
            });
        }
    });

    if (bulkOps.length > 0) {
        await Order.bulkWrite(bulkOps, session ? { session } : {});
    }

    return state;
};

const createPayments = async (entries, ctx, session = null) => {
    if (!entries || entries.length === 0) return [];

    const actor = {
        userType: ctx.user?.role || 'admin',
        workerId: ctx.user?.role === 'worker' ? ctx.user._id : null,
        name: ctx.user?.name || 'Admin'
    };

    const docs = [];
    for (const item of entries) {
        const seq = await nextSeq('payment', session);
        docs.push({
            customer: item.customer,
            order: item.order || null,
            kind: item.kind,
            applyTo: item.applyTo,
            amount: round2(item.amount),
            method: item.method || 'Cash',
            source: item.source,
            date: item.date || new Date(),
            seq,
            receiptNumber: 'RCT-' + String(seq).padStart(6, '0'),
            note: item.note || '',
            status: 'active',
            createdBy: actor
        });
    }

    const created = await Payment.create(docs, session ? { session, ordered: true } : {});
    return created;
};

const assertAccountSane = (state) => {
    if (state.credit < -EPS) {
        throw httpError(409, 'Operation rejected: customer credit would become negative');
    }
    if (state.orders.some((o) => o.paidAmount < -EPS)) {
        throw httpError(409, 'Operation rejected: order paid amount would become negative');
    }
};

const getOpenOrders = (state, orders) => {
    const orderMap = new Map();
    orders.forEach((o) => orderMap.set(String(o._id), o));

    return state.orders
        .filter((o) => o.dueAmount > EPS)
        .sort((a, b) => new Date(a.deliveredAt || 0).getTime() - new Date(b.deliveredAt || 0).getTime())
        .map((o) => {
            const raw = orderMap.get(o.orderId);
            return {
                orderId: o.orderId,
                _id: o.orderId,
                orderNumber: raw ? raw.orderNumber : null,
                bookingDate: raw ? raw.bookingDate : null,
                deliveredAt: o.deliveredAt,
                netAmount: o.netAmount,
                paidAmount: o.paidAmount,
                // Payable now. For a partly delivered order this is less than its whole balance.
                balanceAmount: o.dueAmount,
                due: o.dueAmount,
                partlyDelivered: Boolean(raw && raw.orderStatus !== 'Delivered')
            };
        });
};

const withIdempotency = async (key, scope, work, session = null) => {
    if (!key) return work();

    const cleanKey = String(key).trim();
    if (cleanKey.length < 8 || cleanKey.length > 100) {
        throw httpError(400, 'Invalid idempotency key length (must be between 8 and 100 characters)');
    }

    let q = IdempotencyKey.findOne({ key: cleanKey, scope });
    if (session) q = q.session(session);
    const existing = await q;

    if (existing) {
        return existing.response;
    }

    const result = await work();

    await IdempotencyKey.create(
        [{ key: cleanKey, scope, status: 200, response: result }],
        session ? { session } : {}
    );

    return result;
};

module.exports = {
    toCoreOrder,
    loadAccountData,
    recalculateCustomer,
    createPayments,
    assertAccountSane,
    getOpenOrders,
    withIdempotency
};

