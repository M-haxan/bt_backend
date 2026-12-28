const Order = require('../models/Order');
const ShopSetting = require('../models/ShopSetting');
const catchAsync = require('../middleware/asyncHandler');
const httpError = require('../utils/httpError');
const { toText } = require('../utils/orderPricing');
const { isDateKey, addDays, diffDays, capacityOn } = require('../services/capacityCore');
const { getCapacitySettings, needsStitching, loadPlan, OPEN } = require('../services/capacityService');

const MAX_SUITS_PER_DAY = 1000;

const toNumber = (value, label, max, { integer = false } = {}) => {
    const n = value === '' || value === null || value === undefined ? 0 : Number(value);
    if (!Number.isFinite(n) || n < 0 || n > max || (integer && !Number.isInteger(n))) {
        throw httpError(400, `${label} must be ${integer ? 'a whole number' : 'a number'} from 0 to ${max}`);
    }
    return n;
};
const requireDate = (value, label = 'Date') => {
    if (!isDateKey(value)) throw httpError(400, `${label} is not a valid date`);
    return value;
};

// GET /api/capacity/settings
const getSettings = catchAsync(async (req, res) => {
    res.json(await getCapacitySettings());
});

// PUT /api/capacity/settings (admin)
const updateSettings = catchAsync(async (req, res) => {
    const { dailySuits, weeklyOff = [], readyDaysBefore, specialDates = [] } = req.body;
    if (!Array.isArray(weeklyOff) || !Array.isArray(specialDates) || specialDates.length > 100) {
        throw httpError(400, 'Invalid capacity settings');
    }
    const off = [...new Set(weeklyOff.map(Number))].sort();
    if (off.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw httpError(400, 'Invalid weekly holiday');

    const special = specialDates.map((s) => {
        const entry = {
            label: toText(s && s.label, 60),
            from: requireDate(s && s.from, 'Special dates: "From"'),
            to: requireDate(s && s.to, 'Special dates: "To"'),
            suitsPerDay: toNumber(s.suitsPerDay, 'Special dates: suits per day', MAX_SUITS_PER_DAY)
        };
        if (entry.to < entry.from) throw httpError(400, `Special dates: ${entry.from} is after ${entry.to}`);
        return entry;
    }).sort((a, b) => a.from.localeCompare(b.from));
    special.forEach((s, i) => {
        if (i > 0 && s.from <= special[i - 1].to) {
            throw httpError(400, `Special dates overlap: ${s.from} is already part of ${special[i - 1].label || special[i - 1].from}`);
        }
    });

    const shop = (await ShopSetting.findOne()) || new ShopSetting();
    shop.capacity = {
        dailySuits: toNumber(dailySuits, 'Suits per day', MAX_SUITS_PER_DAY),
        weeklyOff: off,
        readyDaysBefore: toNumber(readyDaysBefore, 'Ready days before delivery', 7, { integer: true }),
        specialDates: special
    };
    await shop.save();

    const { plan } = await loadPlan();
    res.json({ settings: await getCapacitySettings(), overbooked: plan ? plan.overbooked : null });
});

// GET /api/capacity/calendar?from=&to=
const getCalendar = catchAsync(async (req, res) => {
    const from = requireDate(req.query.from, 'From');
    const to = requireDate(req.query.to, 'To');
    const length = diffDays(from, to) + 1;
    if (length < 1 || length > 100) throw httpError(400, 'Please ask for 1 to 100 days');

    const { enabled, settings, today, plan, jobs, undated } = await loadPlan();
    if (!enabled) return res.json({ enabled, today, days: [] });

    const days = Array.from({ length }, (_, i) => {
        const date = addDays(from, i);
        const dayCapacity = capacityOn(settings, date);
        const due = jobs.filter((j) => j.due === date).reduce((sum, j) => sum + j.suits, 0);
        if (date < today) return { date, status: 'past', due };
        const free = plan.freeFor(date);
        let status = 'available';
        if (free < 1) status = 'full';
        else if (free < Number(settings.dailySuits)) status = 'limited';
        return { date, status, closed: dayCapacity === 0, capacity: dayCapacity, due, free: Math.floor(free), over: plan.overBy(date) };
    });
    res.json({
        enabled, today, days, undated,
        late: jobs.filter((j) => j.due < today).reduce((sum, j) => sum + j.suits, 0),
        overbooked: plan.overbooked
    });
});

// GET /api/capacity/check?date=&units=&excludeOrderId=
const checkDate = catchAsync(async (req, res) => {
    const date = requireDate(req.query.date);
    const units = toNumber(req.query.units, 'Units', 100000);
    const { enabled, settings, today, plan } = await loadPlan({ excludeOrderId: toText(req.query.excludeOrderId, 24) || null });
    if (!enabled) return res.json({ enabled });

    const free = plan.freeFor(date);
    const ok = free >= units;
    res.json({
        enabled, date, units, free, ok,
        past: date < today,
        closed: capacityOn(settings, date) === 0,
        nextDate: ok ? null : plan.nextAvailable(date, units)
    });
});

// GET /api/capacity/day?date= : what is behind the number of this day
const getDayOrders = catchAsync(async (req, res) => {
    const date = requireDate(req.query.date);
    const orders = await Order.find({
        ...OPEN,
        deliveryDate: { $gte: new Date(`${date}T00:00:00Z`), $lt: new Date(`${addDays(date, 1)}T00:00:00Z`) }
    }).sort({ orderNumber: 1 }).populate('customer', 'name').lean();

    const { enabled, today, plan, jobs = [], finished } = await loadPlan();
    const planned = enabled && date >= today;
    res.json({
        date,
        // capacity from today to this date - work already taken = free
        room: planned ? plan.explain(date) : null,
        // to be delivered on this day
        due: orders.map((o) => ({
            _id: o._id,
            orderNumber: o.orderNumber,
            customerName: o.customer?.name || 'Unknown',
            suits: o.suits.length,
            toStitch: o.suits.filter((s) => needsStitching(o, s)).length
        })),
        // other work that has to be done by then: late orders and orders with another date
        others: planned
            ? jobs.filter((j) => j.due !== date && plan.takesRoomOf(j.due, date))
                .sort((x, y) => x.due.localeCompare(y.due))
                .map((j) => ({ _id: j._id, orderNumber: j.orderNumber, customerName: j.customerName, due: j.due, late: j.due < today, toStitch: j.suits }))
            : [],
        finishedToday: planned ? finished : []
    });
});

module.exports = { getSettings, updateSettings, getCalendar, checkDate, getDayOrders };
