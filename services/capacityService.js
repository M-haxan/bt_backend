'use strict';
const Order = require('../models/Order');
const ShopSetting = require('../models/ShopSetting');
const TailoringService = require('../models/TailoringService');
const httpError = require('../utils/httpError');
const { isEnabled, buildPlan } = require('./capacityCore');

const PK_OFFSET_MS = 5 * 3600000; // Asia/Karachi, no daylight saving
const todayKey = () => new Date(Date.now() + PK_OFFSET_MS).toISOString().slice(0, 10);
// Delivery dates are saved as midnight UTC of the chosen day
const dateKeyOf = (date) => new Date(date).toISOString().slice(0, 10);

const getCapacitySettings = async (session = null) => {
    const shop = await ShopSetting.findOne().session(session).lean();
    return {
        dailySuits: 0, weeklyOff: [], readyDaysBefore: 0, specialDates: [],
        ...((shop && shop.capacity) || {})
    };
};

// Garment name -> how many normal suits of work it is
const getUnitLookup = async (session = null) => {
    const services = await TailoringService.find({ itemType: { $ne: 'customization' } }).session(session).lean();
    const units = new Map(services.map((s) => [s.serviceName, s.capacityUnits ?? 1]));
    return (serviceType) => units.get(serviceType) ?? 1;
};

const needsStitching = (order, suit) => {
    if (suit.deliveredAt || ['Delivered', 'Cancelled'].includes(order.orderStatus)) return false;
    if (order.orderStatus === 'Completed') return suit.stitchingStatus === 'Rework Required';
    return suit.stitchingStatus !== 'Stitched';
};
const pendingUnits = (order, unitsOf) =>
    (order.suits || []).filter((s) => needsStitching(order, s)).reduce((sum, s) => sum + unitsOf(s.serviceType), 0);

const OPEN = { orderStatus: { $nin: ['Delivered', 'Cancelled'] } };
const FIELDS = 'orderNumber customer orderStatus deliveryDate suits.serviceType suits.stitchingStatus suits.deliveredAt suits.stitching.approvedAt';

// Everything needed to answer "is this date free?"
const loadPlan = async ({ excludeOrderId = null, session = null } = {}) => {
    const settings = await getCapacitySettings(session);
    const today = todayKey();
    if (!isEnabled(settings)) return { enabled: false, settings, today };

    const startOfToday = new Date(new Date(`${today}T00:00:00Z`).getTime() - PK_OFFSET_MS);
    const unitsOf = await getUnitLookup(session);
    const orders = await Order.find({
        $or: [OPEN, { 'suits.stitching.approvedAt': { $gte: startOfToday } }]
    }).select(FIELDS).populate('customer', 'name').session(session).lean();

    const jobs = [];
    const finished = []; // suits approved today: they have used up a part of today's capacity
    let doneToday = 0;
    let undated = 0; // open orders without a delivery date cannot be planned
    orders.forEach((order) => {
        const about = { _id: order._id, orderNumber: order.orderNumber, customerName: order.customer?.name || 'Unknown' };
        const done = order.suits.filter((s) => s.stitchingStatus === 'Stitched' && s.stitching?.approvedAt >= startOfToday);
        if (done.length) {
            const doneUnits = done.reduce((sum, s) => sum + unitsOf(s.serviceType), 0);
            doneToday += doneUnits;
            finished.push({ ...about, suits: done.length, units: doneUnits });
        }
        if (excludeOrderId && String(order._id) === String(excludeOrderId)) return;
        const units = pendingUnits(order, unitsOf);
        const suits = order.suits.filter((s) => needsStitching(order, s)).length;
        if (!suits) return;
        if (!order.deliveryDate) undated += suits;
        else jobs.push({ ...about, due: dateKeyOf(order.deliveryDate), units, suits });
    });

    return {
        enabled: true, settings, today, unitsOf, jobs, finished, undated,
        plan: buildPlan({ settings, today, jobs, doneToday })
    };
};

// Workers cannot book on a full date. The admin can: the order form warns first.
// Call inside the saving transaction, so two bookings at the same moment cannot both take the last place.
const assertRoomForOrder = async ({ user, order, previous = null, session = null }) => {
    if (user.role === 'admin' || !order.deliveryDate) return;
    const capacity = await loadPlan({ excludeOrderId: previous && order._id, session });
    if (!capacity.enabled) return;

    const units = pendingUnits(order, capacity.unitsOf);
    const due = dateKeyOf(order.deliveryDate);
    if (units <= 0) return;
    if (previous) {
        // An edit that does not ask for more work or an earlier date is always fine
        const before = pendingUnits(previous, capacity.unitsOf);
        const sameOrLater = previous.deliveryDate && due >= dateKeyOf(previous.deliveryDate);
        if (units <= before && sameOrLater) return;
    }
    if (capacity.plan.freeFor(due) >= units) return;

    const next = capacity.plan.nextAvailable(due, units);
    throw httpError(400, `${due} is full. ${next ? `The next available date is ${next}.` : ''} Please choose another date or ask the admin.`);
};

module.exports = { todayKey, dateKeyOf, getCapacitySettings, needsStitching, pendingUnits, getUnitLookup, loadPlan, assertRoomForOrder, OPEN };
