'use strict';
const httpError = require('./httpError');
const { round2 } = require('./orderPricing');

const sumDelivered = (order) => round2((order.deliveries || []).reduce((sum, d) => sum + d.amount, 0));
const isPartlyDelivered = (order) =>
    (order.deliveries || []).length > 0 && !['Delivered', 'Cancelled'].includes(order.orderStatus);

const labelOf = (itemType, item) =>
    itemType === 'suit' ? item.serviceType || 'Suit' : item.description || 'Alteration';

const pendingItems = (order) => [
    ...order.suits.map((item) => ({ itemType: 'suit', item })),
    ...order.alterations.map((item) => ({ itemType: 'alteration', item }))
].filter(({ item }) => !item.deliveredAt);

// A suit is handed over only after QC: a delivered order is locked, so its karigar could never get the wage.
const assertPassedQc = (selected) => {
    const suit = selected.find(({ itemType, item }) => itemType === 'suit' && item.stitchingStatus !== 'Stitched');
    if (suit) throw httpError(400, `Suit ${suit.item.suitNumber || labelOf('suit', suit.item)} has not passed QC yet. The admin must approve it before it can be delivered.`);
    return selected;
};

// Which items are being handed over. No selection at all = everything that is left.
const selectItems = (order, { suitIds, alterationIds }) => {
    const pending = pendingItems(order);
    if (suitIds === undefined && alterationIds === undefined) return assertPassedQc(pending);

    const wanted = new Set();
    [suitIds, alterationIds].forEach((ids) => {
        if (ids === undefined) return;
        if (!Array.isArray(ids)) throw httpError(400, 'suitIds and alterationIds must be lists');
        ids.forEach((id) => wanted.add(String(id)));
    });
    if (wanted.size === 0) throw httpError(400, 'Select at least one suit to deliver');

    const selected = pending.filter(({ item }) => wanted.has(String(item._id)));
    if (selected.length !== wanted.size) {
        throw httpError(400, 'A selected suit is already delivered or is not part of this order. Please refresh the page and try again.');
    }
    return assertPassedQc(selected);
};

// The bill value of the selected items. A discount is shared by price; the last hand-over
// takes whatever is left, so all hand-overs together are exactly the bill.
const priceDelivery = (order, selected) => {
    const remaining = round2(Number(order.netAmount) - sumDelivered(order));
    const isFinal = selected.length === pendingItems(order).length;
    const ratio = order.discountAmount > 0 && order.subtotal > 0 ? order.netAmount / order.subtotal : 1;
    const amounts = selected.map(({ item }) => {
        const price = Number(item.price) || 0;
        return ratio === 1 ? round2(price) : Math.round(price * ratio);
    });

    const total = round2(amounts.reduce((sum, a) => sum + a, 0));
    const target = isFinal ? remaining : Math.min(total, remaining);
    const largest = amounts.indexOf(Math.max(...amounts));
    amounts[largest] = round2(amounts[largest] + target - total);

    return { isFinal, amount: target, amounts };
};

module.exports = { sumDelivered, isPartlyDelivered, labelOf, pendingItems, selectItems, priceDelivery };
