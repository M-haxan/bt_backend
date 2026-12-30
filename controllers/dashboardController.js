const Order = require('../models/Order');
const catchAsync = require('../middleware/asyncHandler');

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const OPEN = { orderStatus: { $nin: ['Delivered', 'Cancelled'] } };

// Delivery tabs, counted from midnight in Pakistan
const deliveryRanges = () => {
    const pktNow = Date.now() + PKT_OFFSET_MS;
    const midnight = pktNow - (pktNow % DAY_MS) - PKT_OFFSET_MS;
    const day = (n) => new Date(midnight + n * DAY_MS);
    return {
        overdue: { $lt: day(0) },
        today: { $gte: day(0), $lt: day(1) },
        in3days: { $gte: day(1), $lt: day(4) },
        nextWeek: { $gte: day(4) }
    };
};

// GET /api/orders/dashboard - only the numbers and the one page of orders that the dashboard shows
const getOrdersDashboard = catchAsync(async (req, res) => {
    const ranges = deliveryRanges();
    const filterOf = (tab) => (Object.hasOwn(ranges, tab) ? { ...OPEN, deliveryDate: ranges[tab] } : OPEN);

    const deliveries = String(req.query.deliveries || 'today');
    const currentPage = Math.max(1, parseInt(req.query.page, 10) || 1);
    const pageSize = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 10));
    const tabs = ['overdue', 'today', 'in3days', 'nextWeek', 'all'];

    const [orders, totalOrders, suitGroups, ...tabCounts] = await Promise.all([
        Order.find(filterOf(deliveries))
            .select('orderNumber customer deliveryDate orderStatus balanceAmount suits._id')
            .populate('customer', 'name phone whatsapp')
            .sort({ deliveryDate: 1, _id: 1 })
            .skip((currentPage - 1) * pageSize)
            .limit(pageSize)
            .lean(),
        Order.countDocuments({}),
        Order.aggregate([
            { $match: { orderStatus: { $ne: 'Cancelled' } } },
            { $project: { orderStatus: 1, 'suits.stitchingStatus': 1, 'suits.deliveredAt': 1 } },
            { $unwind: '$suits' },
            {
                $group: {
                    _id: {
                        status: { $ifNull: ['$suits.stitchingStatus', 'Pending'] },
                        // handed over: with the whole order, or alone
                        delivered: { $or: [{ $eq: ['$orderStatus', 'Delivered'] }, { $gt: ['$suits.deliveredAt', null] }] }
                    },
                    count: { $sum: 1 }
                }
            }
        ]),
        ...tabs.map((tab) => Order.countDocuments(filterOf(tab)))
    ]);

    const inShop = (status) => suitGroups
        .filter((g) => g._id.status === status && !g._id.delivered)
        .reduce((sum, g) => sum + g.count, 0);
    const counts = Object.fromEntries(tabs.map((tab, i) => [tab, tabCounts[i]]));
    const totalRecords = Object.hasOwn(counts, deliveries) ? counts[deliveries] : counts.all;

    res.status(200).json({
        totalOrders,
        suits: {
            total: suitGroups.reduce((sum, g) => sum + g.count, 0),
            cuttingPending: inShop('Pending'),
            stitching: inShop('Assigned'),
            inspection: inShop('Submitted for Inspection'),
            rework: inShop('Rework Required'),
            ready: inShop('Stitched')
        },
        deliveryCounts: counts,
        orders,
        pagination: {
            totalRecords,
            currentPage,
            totalPages: Math.ceil(totalRecords / pageSize) || 1,
            pageSize
        }
    });
});

module.exports = { getOrdersDashboard };
