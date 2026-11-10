'use strict';
// ============================================================================
// PURE accounting core: no database, no Express. Everything is derived from
//   customer.legacyBalance + orders + payments
// so cached numbers can never drift: they can always be recomputed.
// ============================================================================

const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
const EPS = 0.005;
const isActive = (p) => p.status !== 'voided';
const time = (d) => new Date(d).getTime();

// payment = { _id, kind, applyTo, order, amount, status, date, seq }
//   kind:     'receipt' | 'refund' | 'credit_applied' | 'credit_created'
//   applyTo:  'order' | 'opening' | 'credit'
//
//   receipt        + order   : money in, reduces that order's balance
//   receipt        + opening : money in, reduces legacy (opening) due
//   receipt        + credit  : money in, kept as customer credit
//   refund         + order   : money out, returns what was paid on an order
//   refund         + credit  : money out, returns customer credit
//   credit_applied + order/opening : NON-cash: credit pool -> pays that order / opening due
//   credit_created + order   : NON-cash: order's paid amount -> credit pool (cancel to credit)

// Mutable running state, used by both computeState and buildStatement
const newRunning = (customer, orders) => {
    const byOrder = new Map();
    orders.forEach((o) => byOrder.set(String(o._id), { order: o, paid: 0, delivered: false }));
    const legacy = round2(customer.legacyBalance || 0);
    return {
        byOrder,
        legacyDue: Math.max(0, legacy),
        openingPaid: 0,
        credit: Math.max(0, -legacy)
    };
};

const applyPayment = (st, p) => {
    const amt = round2(p.amount);
    const target = p.order ? st.byOrder.get(String(p.order)) : null;
    switch (p.kind) {
        case 'receipt':
            if (p.applyTo === 'order' && target) target.paid += amt;
            else if (p.applyTo === 'opening') st.openingPaid += amt;
            else if (p.applyTo === 'credit') st.credit += amt;
            break;
        case 'refund':
            if (p.applyTo === 'order' && target) target.paid -= amt;
            else if (p.applyTo === 'credit') st.credit -= amt;
            break;
        case 'credit_applied':
            st.credit -= amt;
            if (p.applyTo === 'order' && target) target.paid += amt;
            else if (p.applyTo === 'opening') st.openingPaid += amt;
            break;
        case 'credit_created':
            if (target) target.paid -= amt;
            st.credit += amt;
            break;
        default:
            break;
    }
};

const orderBalanceOf = (entry) => {
    const o = entry.order;
    if (o.status === 'Cancelled') return 0;
    return Math.max(0, round2(round2(o.netAmount) - round2(entry.paid)));
};

const snapshot = (st) => {
    const openingDue = Math.max(0, round2(st.legacyDue - st.openingPaid));
    let ordersDue = 0;
    st.byOrder.forEach((e) => { if (e.delivered) ordersDue += orderBalanceOf(e); });
    const dues = round2(openingDue + ordersDue);
    const credit = round2(st.credit);
    return { openingDue, dues, credit, khataBalance: round2(dues - credit) };
};

// Current state of one customer
const computeState = ({ customer, orders, payments }) => {
    const st = newRunning(customer, orders);
    st.byOrder.forEach((e) => { e.delivered = e.order.status === 'Delivered'; });
    payments.filter(isActive).forEach((p) => applyPayment(st, p));
    const snap = snapshot(st);
    const orderStates = [...st.byOrder.values()].map((e) => ({
        orderId: String(e.order._id),
        netAmount: round2(e.order.netAmount),
        paidAmount: round2(e.paid),
        balanceAmount: orderBalanceOf(e),
        delivered: e.delivered,
        deliveredAt: e.order.deliveredAt || null
    }));
    return { ...snap, orders: orderStates };
};

// Where does money go? preferred order first, then opening due, then oldest delivered order first.
// Whatever is left over is the "leftover" -> becomes customer credit.
const allocateDues = (amount, state, { preferOrderId = null, excludeOrderId = null } = {}) => {
    let left = round2(amount);
    const allocations = [];
    const take = (target, due) => {
        const a = Math.min(left, round2(due));
        if (a > EPS) {
            allocations.push({ ...target, amount: round2(a) });
            left = round2(left - a);
        }
    };
    const open = state.orders
        .filter((o) => o.delivered && o.balanceAmount > EPS && o.orderId !== excludeOrderId)
        .sort((a, b) => time(a.deliveredAt || 0) - time(b.deliveredAt || 0));

    if (preferOrderId) {
        const pref = open.find((o) => o.orderId === String(preferOrderId));
        if (pref) take({ applyTo: 'order', orderId: pref.orderId }, pref.balanceAmount);
    }
    if (state.openingDue > EPS) take({ applyTo: 'opening' }, state.openingDue);
    open.forEach((o) => {
        if (o.orderId !== String(preferOrderId)) take({ applyTo: 'order', orderId: o.orderId }, o.balanceAmount);
    });
    return { allocations, leftover: left };
};

// Statement: replay events in time order. Each line's balance is the khata AFTER that event.
const buildStatement = ({ customer, orders, payments }) => {
    const st = newRunning(customer, orders);
    const events = [];
    orders
        .filter((o) => o.status === 'Delivered' && o.deliveredAt)
        .forEach((o) => events.push({ t: time(o.deliveredAt), rank: 0, seq: 0, type: 'delivery', order: o }));
    payments.filter(isActive).forEach((p) =>
        events.push({ t: time(p.date), rank: 1, seq: p.seq || 0, type: 'payment', payment: p }));
    events.sort((a, b) => a.t - b.t || a.rank - b.rank || a.seq - b.seq);

    const entries = [];
    let prev = snapshot(st).khataBalance;
    if (Math.abs(prev) > EPS) {
        entries.push({ type: 'opening', description: 'Opening / legacy balance', delta: prev, balance: prev });
    }
    events.forEach((ev) => {
        if (ev.type === 'delivery') {
            st.byOrder.get(String(ev.order._id)).delivered = true;
        } else {
            applyPayment(st, ev.payment);
        }
        const now = snapshot(st).khataBalance;
        entries.push({
            date: ev.type === 'delivery' ? ev.order.deliveredAt : ev.payment.date,
            type: ev.type === 'delivery' ? 'delivery' : `${ev.payment.kind}:${ev.payment.applyTo}`,
            orderId: ev.type === 'delivery' ? String(ev.order._id) : (ev.payment.order ? String(ev.payment.order) : null),
            amount: ev.type === 'delivery' ? round2(ev.order.netAmount) : round2(ev.payment.amount),
            delta: round2(now - prev),
            balance: now
        });
        prev = now;
    });
    return { entries, finalBalance: prev };
};

module.exports = { round2, EPS, computeState, allocateDues, buildStatement };

