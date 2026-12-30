const mongoose = require('mongoose');
const Order = require('../models/Order');
const Customer = require('../models/Customer');
const CustomerLedger = require('../models/CustomerLedger');
const Payment = require('../models/Payment');
const AuditLog = require('../models/AuditLog');
const WorkerLedger = require('../models/WorkerLedger');
const TailoringService = require('../models/TailoringService');
const catchAsync = require('../middleware/asyncHandler');
const httpError = require('../utils/httpError');
const escapeRegex = require('../utils/escapeRegex');
const { customerFieldsFor } = require('../utils/customerFields');
const { runInTransaction } = require('../utils/withTransaction');
const { computeState, allocateDues } = require('../services/accountingCore');
const {
    recalculateCustomer,
    createPayments,
    getOpenOrders,
    withIdempotency,
    loadAccountData
} = require('../services/accountingService');
const {
    WORKERS_CAN_SET_CUSTOM_PRICES,
    MAX_SUITS_PER_ORDER,
    round2,
    toMoney,
    toPercent,
    toText,
    parseJsonField,
    buildCatalogue,
    cleanSuit,
    cleanAlterations,
    calculateSubtotals,
    resolveNewAdjustment,
    applyAdjustment,
    hasProductionStarted
} = require('../utils/orderPricing');

const { assertRoomForOrder } = require('../services/capacityService');
const { getFamilyIds } = require('../services/familyService');
const { sumDelivered, isPartlyDelivered, labelOf, pendingItems, selectItems, priceDelivery } = require('../utils/orderDelivery');

// Cloudinary helpers import kiye
const { getImageMetadata, deleteUploadedImage } = require('../config/cloudinary');

// WHO is doing this action. Always taken from the login token, never from the request body.
const actorFrom = (user) =>
    user.role === 'admin'
        ? { userType: 'admin', name: user.name || 'Admin' }
        : { userType: 'worker', workerId: user._id, name: user.name || 'Worker' };

const parseDate = (value, label) => {
    if (!value) return undefined;
    const date = new Date(value);
    if (Number.isNaN(date.getTime())) {
        throw httpError(400, `${label} is not a valid date`);
    }
    return date;
};

// Matches uploaded fabric photos to suits.
// The frontend sends "fabricImageSuitIndexes" (e.g. [1, 3]) = which suits the photos belong to.
const mapUploadedImages = (req, suitCount, positionalFallback) => {
    const map = new Map();
    const files = req.files || [];
    if (files.length === 0) return map;

    const indexes = parseJsonField(req.body.fabricImageSuitIndexes, null);
    const hasIndexes = Array.isArray(indexes) && indexes.length === files.length;

    files.forEach((file, i) => {
        const suitIndex = hasIndexes ? Number(indexes[i]) : (positionalFallback ? i : -1);
        if (Number.isInteger(suitIndex) && suitIndex >= 0 && suitIndex < suitCount) {
            const { imageUrl, imagePublicId } = getImageMetadata(file);
            map.set(suitIndex, { url: imageUrl, publicId: imagePublicId });
        }
    });
    return map;
};

// 1. CREATE - Naya Order Create Karna (Phase 1: Pure order bill, no khata merging)
const createOrder = catchAsync(async (req, res) => {
    const isAdmin = req.user.role === 'admin';
    const canCustomize = isAdmin || WORKERS_CAN_SET_CUSTOM_PRICES;

    const { customer } = req.body;
    const rawSuits = parseJsonField(req.body.suits);
    const rawAlterations = parseJsonField(req.body.alterations);

    if (!mongoose.isValidObjectId(customer)) {
        throw httpError(400, 'A valid customer is required');
    }
    if (!Array.isArray(rawSuits) || !Array.isArray(rawAlterations)) {
        throw httpError(400, 'Invalid suits or alterations data');
    }
    if (rawSuits.length === 0 && rawAlterations.length === 0) {
        throw httpError(400, 'At least one suit or alteration is required');
    }
    if (rawSuits.length > MAX_SUITS_PER_ORDER) {
        throw httpError(400, `An order can have at most ${MAX_SUITS_PER_ORDER} suits`);
    }

    const customerDoc = await Customer.findById(customer);
    if (!customerDoc) {
        throw httpError(404, 'Customer not found');
    }
    if (customerDoc.familyHead) {
        throw httpError(400, `${customerDoc.name} is a family member. Book the order under the family head and choose ${customerDoc.name} on the suit.`);
    }
    const allowedWearers = await getFamilyIds(customerDoc);

    const discountPercent = toPercent(req.body.discountPercent);
    if (discountPercent > 0 && !canCustomize) {
        throw httpError(400, 'Only admin can give a discount');
    }

    // The SERVER's price list decides prices, not the browser
    const catalogue = buildCatalogue(await TailoringService.find({ isActive: { $ne: false } }).lean());
    const imageBySuit = mapUploadedImages(req, rawSuits.length, true);

    const alterations = cleanAlterations(rawAlterations, { customerId: customer, allowedWearers });

    // Prepare suits without numbers first
    const baseSuits = rawSuits.map((raw, index) => ({
        ...cleanSuit(raw, { customerId: customer, allowedWearers, catalogue, canCustomize }),
        ...(imageBySuit.has(index) ? { fabricImage: imageBySuit.get(index) } : {})
    }));

    // Calculate subtotal, discount, netAmount (= bill)
    const { subtotal, discountAmount, discountedSubtotal } = calculateSubtotals({
        suits: baseSuits,
        alterations,
        discountPercent
    });
    if (subtotal <= 0) {
        throw httpError(400, 'Order total cannot be zero');
    }

    const netAmount = discountedSubtotal;
    const totalAmount = netAmount;

    const advancePaid = toMoney(req.body.advancePaid, 'Advance');
    if (advancePaid > netAmount) {
        throw httpError(400, 'Advance cannot be more than the total order bill');
    }

    const paymentMethod = toText(req.body.paymentMethod, 30) || 'Cash';
    const bookingDate = parseDate(req.body.bookingDate, 'Booking date') || new Date();
    const deliveryDate = parseDate(req.body.deliveryDate, 'Delivery date');

    let savedOrder;
    let attempts = 0;
    const maxAttempts = 3;

    while (attempts < maxAttempts) {
        try {
            attempts++;
            savedOrder = await runInTransaction(async (session) => {
                return withIdempotency(req.body.idempotencyKey, `order:create:${customer}`, async () => {
                    const lastOrder = await Order.findOne().sort({ orderNumber: -1 }).session(session);
                    const nextOrderNumber = lastOrder && lastOrder.orderNumber ? lastOrder.orderNumber + 1 : 1;

                    const numberedSuits = baseSuits.map((s, idx) => ({
                        ...s,
                        suitNumber: `BT-${nextOrderNumber}-${idx + 1}`
                    }));

                    const newOrder = new Order({
                        orderNumber: nextOrderNumber,
                        customer,
                        suits: numberedSuits,
                        alterations,
                        subtotal,
                        discountPercent,
                        discountAmount,
                        netAmount,
                        totalAmount,
                        advancePaid,
                        paidAmount: 0,
                        balanceAmount: netAmount,
                        deliveryDate,
                        bookingDate,
                        createdBy: actorFrom(req.user)
                    });

                    await assertRoomForOrder({ user: req.user, order: newOrder, session });
                    const created = await newOrder.save({ session });

                    if (advancePaid > 0) {
                        await createPayments(
                            [
                                {
                                    customer,
                                    order: created._id,
                                    kind: 'receipt',
                                    applyTo: 'order',
                                    amount: advancePaid,
                                    method: paymentMethod,
                                    source: 'booking',
                                    // Record actual collection time so backdated bookings don't shift today's cash report
                                    date: new Date(),
                                    note: `Advance paid at booking for order #BT-${nextOrderNumber}`
                                }
                            ],
                            { user: req.user },
                            session
                        );
                    }

                    await recalculateCustomer(customer, session);

                    return created;
                }, session);
            });
            break;
        } catch (err) {
            if (err.code === 11000 && attempts < maxAttempts) {
                continue;
            }
            throw err;
        }
    }

    const populatedOrder = await Order.findById(savedOrder._id)
        .populate('customer', customerFieldsFor(req.user))
        .populate('suits.wearer', customerFieldsFor(req.user))
        .populate('alterations.wearer', customerFieldsFor(req.user));

    res.status(201).json(populatedOrder);
});

// Money totals for the Payments page
const getFinancialStats = async () => {
    // Financial Aggregations (Asia/Karachi UTC+5 time zone)
    const now = new Date();
    const karachiMs = now.getTime() + (5 * 60 * 60 * 1000);
    const kDate = new Date(karachiMs);
    const ky = kDate.getUTCFullYear();
    const km = kDate.getUTCMonth();
    const kd = kDate.getUTCDate();
    const startOfToday = new Date(Date.UTC(ky, km, kd, 0, 0, 0) - (5 * 60 * 60 * 1000));
    const endOfToday = new Date(Date.UTC(ky, km, kd, 23, 59, 59, 999) - (5 * 60 * 60 * 1000));

    const [
        todayAdvanceResult, 
        todayDeliveryResult,
        todaySettlementResult,
        todayRefundResult,
        receivablesResult,
        partialResult,
        fullyPaidCount,
        unpaidCount
    ] = await Promise.all([
        // 1. Advance Cash collected at counter today (from Payment receipts)
        Payment.aggregate([
            { $match: { status: 'active', kind: 'receipt', source: { $in: ['booking', 'advance'] }, date: { $gte: startOfToday, $lte: endOfToday } } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]),
        // 2. Delivery Cash collected at counter today (from Payment receipts)
        Payment.aggregate([
            { $match: { status: 'active', kind: 'receipt', source: 'delivery', date: { $gte: startOfToday, $lte: endOfToday } } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]),
        // 2b. Settlement Cash collected at counter today
        Payment.aggregate([
            { $match: { status: 'active', kind: 'receipt', source: 'settlement', date: { $gte: startOfToday, $lte: endOfToday } } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]),
        // 2c. Cash refunds issued today (order cancel refunds + credit refunds)
        Payment.aggregate([
            { $match: { status: 'active', kind: 'refund', date: { $gte: startOfToday, $lte: endOfToday } } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]),
        // 3. Total Outstanding Receivables in shop (from Customer duesBalance)
        Customer.aggregate([
            { $group: { _id: null, total: { $sum: '$duesBalance' } } }
        ]),
        // 4. Partially paid orders (excluding cancelled)
        Order.aggregate([
            { $match: { orderStatus: { $ne: 'Cancelled' }, balanceAmount: { $gt: 0 }, paidAmount: { $gt: 0 } } },
            { $group: { _id: null, count: { $sum: 1 }, balance: { $sum: '$balanceAmount' } } }
        ]),
        // 5. Fully paid orders (excluding cancelled)
        Order.countDocuments({ orderStatus: { $ne: 'Cancelled' }, balanceAmount: 0 }),
        // 6. Completely unpaid orders (excluding cancelled)
        Order.countDocuments({ orderStatus: { $ne: 'Cancelled' }, paidAmount: 0, balanceAmount: { $gt: 0 } })
    ]);

    const todayAdvance = todayAdvanceResult[0]?.total || 0;
    const todayDeliveryCash = todayDeliveryResult[0]?.total || 0;
    const todaySettlementCash = todaySettlementResult[0]?.total || 0;
    const todayRefunds = todayRefundResult[0]?.total || 0;
    const todayCashCollected = Math.max(0, todayAdvance + todayDeliveryCash + todaySettlementCash - todayRefunds);
    const totalOutstandingBalance = receivablesResult[0]?.total || 0;
    const partialPaidCount = partialResult[0]?.count || 0;
    const partialPaidBalance = partialResult[0]?.balance || 0;

    return {
        todayCashCollected,
        todayAdvance,
        todayDeliveryCash,
        todaySettlementCash,
        todayRefunds,
        totalOutstandingBalance,
        partialPaidCount,
        partialPaidBalance,
        fullyPaidCount: fullyPaidCount || 0,
        unpaidCount: unpaidCount || 0
    };
};

// 2. READ - Sab Orders Dekhna (Supports DB Pagination, Search, and Status Filter)
const getAllOrders = catchAsync(async (req, res) => {
    const { page, limit, search, status, paymentStatus } = req.query;
    const customerFields = customerFieldsFor(req.user);

    let filter = {};

    // 1. Status Filter
    if (status && status !== 'All') {
        if (status === 'PendingQC') {
            filter['suits.stitchingStatus'] = 'Submitted for Inspection';
        } else if (status === 'PartlyDelivered') {
            filter.orderStatus = { $nin: ['Delivered', 'Cancelled'] };
            filter['deliveries.0'] = { $exists: true };
        } else if (status === 'Active') {
            filter.orderStatus = { $nin: ['Delivered', 'Cancelled'] };
        } else {
            filter.orderStatus = status;
        }
    }

    // 1b. Payment Status Filter (same rules as the paid / partial / unpaid counts below)
    const PAYMENT_STATUS_FILTERS = {
        paid: { balanceAmount: 0 },
        partial: { balanceAmount: { $gt: 0 }, paidAmount: { $gt: 0 } },
        unpaid: { balanceAmount: { $gt: 0 }, paidAmount: 0 }
    };
    if (Object.hasOwn(PAYMENT_STATUS_FILTERS, String(paymentStatus))) {
        filter.$and = [{ orderStatus: { $ne: 'Cancelled' } }, PAYMENT_STATUS_FILTERS[paymentStatus]];
    }

    // 2. Search Filter (Customer Name/Phone, Order #, Suit #, Wearer, Fabric, Vol, Design)
    if (search && search.trim()) {
        const rawSearch = search.trim();
        const searchClean = rawSearch.replace(/^#/, '').replace(/^bt[-\s]?/i, '').trim();
        const regex = new RegExp(escapeRegex(rawSearch), 'i');
        const cleanRegex = new RegExp(escapeRegex(searchClean), 'i');

        const customerOr = [{ name: regex }, { phone: cleanRegex }];
        const digits = rawSearch.replace(/\D/g, '');
        if (digits) {
            const num = Number(digits.replace(/^0+/, ''));
            if (!isNaN(num) && num > 0) {
                customerOr.push({ phone: num });
            }
        }

        const matchingCustomers = await Customer.find({
            $or: customerOr
        }).select('_id');
        const customerIds = matchingCustomers.map(c => c._id);

        const searchOr = [
            { customer: { $in: customerIds } },
            { 'suits.wearer': { $in: customerIds } },
            { 'suits.suitNumber': cleanRegex },
            { 'suits.fabricDetails': regex },
            { 'suits.volumeNo': regex },
            { 'suits.customDesign': regex },
            { 'suits.staticTags': regex }
        ];

        if (!isNaN(searchClean) && searchClean !== '') {
            searchOr.push({ orderNumber: Number(searchClean) });
        }

        if (filter.$and) {
            filter.$and.push({ $or: searchOr });
        } else {
            filter.$or = searchOr;
        }
    }

    // If page or limit is provided, perform database-level server-side pagination
    if (page || limit) {
        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(limit, 10) || 10);
        const skip = (currentPage - 1) * pageSize;

        const [
            totalRecords,
            orders,
            financialStats,
            totalPendingQCOrders,
            totalActiveOrders,
            totalDeliveredOrders,
            totalAllOrders
        ] = await Promise.all([
            Order.countDocuments(filter),
            Order.find(filter)
                .populate('customer', customerFields)
                .populate('suits.wearer', customerFields)
                .populate('alterations.wearer', customerFields)
                .sort({ bookingDate: -1, createdAt: -1 })
                .skip(skip)
                .limit(pageSize),
            // Only the admin's Payments page shows the money totals; other lists send stats=0
            req.user.role !== 'admin' || req.query.stats === '0' ? undefined : getFinancialStats(),
            // Tab badges
            Order.countDocuments({ 'suits.stitchingStatus': 'Submitted for Inspection' }),
            Order.countDocuments({ orderStatus: { $nin: ['Delivered', 'Cancelled'] } }),
            Order.countDocuments({ orderStatus: 'Delivered' }),
            Order.countDocuments({})
        ]);
        const totalPages = Math.ceil(totalRecords / pageSize) || 1;

        return res.status(200).json({
            data: orders,
            pagination: {
                totalRecords,
                currentPage,
                totalPages,
                pageSize
            },
            totalPendingQC: totalPendingQCOrders,
            counts: {
                all: totalAllOrders,
                active: totalActiveOrders,
                delivered: totalDeliveredOrders,
                pendingQC: totalPendingQCOrders
            },
            financialStats
        });
    }

    // Otherwise, return full array
    const orders = await Order.find(filter)
        .populate('customer')
        .populate('suits.wearer')
        .populate('alterations.wearer')
        .sort({ bookingDate: -1, createdAt: -1 });
    res.status(200).json(orders);
});

// 3. READ - Customer Specific Orders
const getCustomerOrders = catchAsync(async (req, res) => {
    const customerFields = customerFieldsFor(req.user);

    const orders = await Order.find({ customer: req.params.customerId })
        .populate('customer', customerFields)
        .populate('suits.wearer', customerFields)
        .populate('alterations.wearer', customerFields)
        .sort({ bookingDate: -1 });
    res.status(200).json(orders);
});
// 3.1 READ - Single Order Details By ID (For Order Edit / Full View)
const getOrderById = catchAsync(async (req, res) => {
    const customerFields = customerFieldsFor(req.user);

    const order = await Order.findById(req.params.id)
        .populate('customer', customerFields)
        .populate('suits.wearer', customerFields)
        .populate('alterations.wearer', customerFields)
        .populate('createdBy', 'name userType');

    if (!order) {
        res.status(404);
        throw new Error('Order not found');
    }
    res.status(200).json(order);
});
// 4. UPDATE - Order Status ya Details Change Karna
const updateOrder = catchAsync(async (req, res) => {
    const isAdmin = req.user.role === 'admin';
    const canCustomize = isAdmin || WORKERS_CAN_SET_CUSTOM_PRICES;

    const order = await Order.findById(req.params.id);
    if (!order) {
        throw httpError(404, 'Order not found');
    }

    // Delivered / cancelled orders are locked: editing them would silently change the books
    if (['Delivered', 'Cancelled'].includes(order.orderStatus)) {
        throw httpError(400, `${order.orderStatus} orders are locked and cannot be edited`);
    }
    if (req.body.customer && String(req.body.customer) !== String(order.customer)) {
        throw httpError(400, 'The customer of an existing order cannot be changed');
    }
    const beforeEdit = order.toObject();

    const catalogue = buildCatalogue(await TailoringService.find({ isActive: { $ne: false } }).lean());
    const replacedImageIds = [];

    // Family members, plus anyone already on this order (they may have left the family since)
    const allowedWearers = await getFamilyIds(await Customer.findById(order.customer));
    [...order.suits, ...order.alterations].forEach((item) => item.wearer && allowedWearers.add(String(item.wearer)));
    const partlyDelivered = isPartlyDelivered(order);

    // ---- Suits: MERGE into the existing ones (never replace the whole array) ----
    if (req.body.suits !== undefined) {
        const rawSuits = parseJsonField(req.body.suits);
        if (!Array.isArray(rawSuits)) {
            throw httpError(400, 'Invalid suits data');
        }
        if (rawSuits.length > MAX_SUITS_PER_ORDER) {
            throw httpError(400, `An order can have at most ${MAX_SUITS_PER_ORDER} suits`);
        }

        const idsInRequest = new Set(rawSuits.filter((r) => r && r._id).map((r) => String(r._id)));

        // Suits that are not in the request get removed, but ONLY if no work has started on them
        const toRemove = order.suits.filter((s) => !idsInRequest.has(String(s._id)));
        toRemove.forEach((s) => {
            if (s.deliveredAt) {
                throw httpError(400, `Suit ${s.suitNumber} is already delivered and cannot be removed.`);
            }
            if (hasProductionStarted(s)) {
                throw httpError(400, `Suit ${s.suitNumber} is already in production and cannot be removed. Please refresh the page and try again.`);
            }
        });

        // Next free suit number (never re-use the number of a removed suit)
        let nextSuffix = order.suits.reduce((max, s) => {
            const n = parseInt(String(s.suitNumber || '').split('-').pop(), 10) || 0;
            return Math.max(max, n);
        }, 0) + 1;

        toRemove.forEach((s) => order.suits.pull(s._id));

        const imageBySuit = mapUploadedImages(req, rawSuits.length, false);

        rawSuits.forEach((raw, index) => {
            const existing = raw && raw._id && mongoose.isValidObjectId(raw._id) ? order.suits.id(raw._id) : null;
            if (existing && existing.deliveredAt) return; // handed over: locked
            const cleaned = cleanSuit(raw, { customerId: order.customer, allowedWearers, catalogue, canCustomize, existing });
            const newImage = imageBySuit.get(index);

            if (existing) {
                // set() touches ONLY the fields in `cleaned`.
                // Cutting / stitching / finishing, wages, QC status and workers stay untouched.
                existing.set(cleaned);
                if (newImage) {
                    if (existing.fabricImage && existing.fabricImage.publicId) {
                        replacedImageIds.push(existing.fabricImage.publicId);
                    }
                    existing.fabricImage = newImage;
                }
            } else {
                order.suits.push({
                    ...cleaned,
                    suitNumber: `BT-${order.orderNumber}-${nextSuffix++}`,
                    ...(newImage ? { fabricImage: newImage } : {})
                });
            }
        });
    }

    if (req.body.alterations !== undefined) {
        // Alterations already handed over stay as they are
        const delivered = order.alterations.filter((a) => a.deliveredAt).map((a) => a.toObject());
        const deliveredIds = new Set(delivered.map((a) => String(a._id)));
        const raw = parseJsonField(req.body.alterations);
        const open = Array.isArray(raw) ? raw.filter((a) => !(a && deliveredIds.has(String(a._id)))) : [];
        order.alterations = [...delivered, ...cleanAlterations(open, { customerId: order.customer, allowedWearers })];
    }

    // ---- Money: always recalculated on the server ----
    let discountPercent = Number(order.discountPercent) || 0;
    if (canCustomize && req.body.discountPercent !== undefined) {
        const requested = toPercent(req.body.discountPercent);
        if (partlyDelivered && requested !== discountPercent) {
            throw httpError(400, 'The discount cannot be changed after some suits have been delivered');
        }
        discountPercent = requested;
    }
    if (partlyDelivered && pendingItems(order).length === 0) {
        throw httpError(400, 'All remaining suits cannot be removed here. Use "Cancel remaining suits" instead.');
    }

    const { subtotal, discountAmount, discountedSubtotal } = calculateSubtotals({
        suits: order.suits,
        alterations: order.alterations,
        discountPercent
    });
    if (subtotal <= 0) {
        throw httpError(400, 'Order total cannot be zero');
    }

    const netAmount = discountedSubtotal;
    if (netAmount < (Number(order.paidAmount) || 0)) {
        throw httpError(400, 'Order total cannot be lower than the amount already received. Refund first.');
    }

    if (netAmount < sumDelivered(order)) {
        throw httpError(400, 'Order total cannot be lower than the value of the suits already delivered');
    }

    order.subtotal = subtotal;
    order.discountPercent = discountPercent;
    order.discountAmount = discountAmount;
    order.netAmount = netAmount;
    order.totalAmount = netAmount;
    // advancePaid in body is ignored: payments are records

    const deliveryDate = parseDate(req.body.deliveryDate, 'Delivery date');
    if (deliveryDate) order.deliveryDate = deliveryDate;
    const bookingDate = parseDate(req.body.bookingDate, 'Booking date');
    if (bookingDate) order.bookingDate = bookingDate;

    // ---- Status: only admin, and never "Delivered" or "Cancelled" here ----
    const { orderStatus } = req.body;
    if (orderStatus && orderStatus !== order.orderStatus) {
        if (!isAdmin) {
            throw httpError(403, 'Only admin can change the order status');
        }
        if (orderStatus === 'Delivered') {
            throw httpError(400, 'Delivered status must be set via /api/orders/:id/deliver');
        }
        if (orderStatus === 'Cancelled') {
            throw httpError(400, 'Order cancellation must be performed via /api/orders/:id/cancel');
        }
        if (!['Pending', 'In Progress', 'Completed'].includes(orderStatus)) {
            throw httpError(400, 'Invalid order status');
        }
        order.orderStatus = orderStatus;
    }

    await runInTransaction(async (session) => {
        await assertRoomForOrder({ user: req.user, order, previous: beforeEdit, session });
        await order.save({ session });
        await recalculateCustomer(order.customer, session);
    });

    // Remove replaced photos from Cloudinary (best effort: a failure here must not break the save)
    for (const publicId of replacedImageIds) {
        try {
            await deleteUploadedImage(publicId);
        } catch (error) {
            console.error('Old image cleanup failed:', error.message);
        }
    }

    await order.populate({ path: 'customer', select: customerFieldsFor(req.user) });
    res.status(200).json(order);
});

// 4.1 ADD ORDER PAYMENT (Advance payment on an open order)
const addOrderPayment = catchAsync(async (req, res) => {
    const { id } = req.params;
    const { amount, method = 'Cash', note = '', idempotencyKey } = req.body;

    const numAmount = toMoney(amount, 'Payment amount');
    if (numAmount <= 0) {
        throw httpError(400, 'Payment amount must be greater than zero');
    }

    const result = await runInTransaction(async (session) => {
        return withIdempotency(idempotencyKey, `order:payment:${id}`, async () => {
            const order = await Order.findById(id).session(session);
            if (!order) {
                throw httpError(404, 'Order not found');
            }

            if (order.orderStatus === 'Delivered' || order.orderStatus === 'Cancelled') {
                throw httpError(400, `Cannot add payment to a ${order.orderStatus} order`);
            }

            const { customer, orders, payments } = await loadAccountData(order.customer, session);
            const liveState = computeState({ customer, orders, payments });
            const liveOrder = liveState.orders.find((o) => o.orderId === String(order._id));
            const liveBalance = liveOrder ? liveOrder.balanceAmount : order.balanceAmount;

            if (numAmount > liveBalance) {
                throw httpError(400, `Amount (Rs ${numAmount}) exceeds order balance of Rs ${liveBalance}`);
            }

            const paymentDocs = await createPayments(
                [
                    {
                        customer: order.customer,
                        order: order._id,
                        kind: 'receipt',
                        applyTo: 'order',
                        amount: numAmount,
                        method: method || 'Cash',
                        source: 'advance',
                        note: note || `Advance payment for order #BT-${order.orderNumber}`
                    }
                ],
                { user: req.user },
                session
            );

            const account = await recalculateCustomer(order.customer, session);
            const updatedOrder = await Order.findById(order._id)
                .populate('customer', customerFieldsFor(req.user))
                .session(session);

            return {
                payment: paymentDocs[0],
                order: updatedOrder,
                account
            };
        }, session);
    });

    res.status(201).json(result);
});

// 4.2 GET ORDER PAYMENTS (All payments for an order including voided)
const getOrderPayments = catchAsync(async (req, res) => {
    const { id } = req.params;
    const payments = await Payment.find({ order: id }).sort({ seq: -1 }).lean();
    res.status(200).json(payments);
});

// 5. DELETE - Order Delete Karna (Business rule 8: only if no payments, not delivered, no wages)
const deleteOrder = catchAsync(async (req, res) => {
    const order = await Order.findById(req.params.id);
    if (!order) {
        throw httpError(404, 'Order not found');
    }

    if (order.orderStatus === 'Delivered') {
        throw httpError(400, 'Cannot delete a delivered order. Cancel is also not allowed for delivered orders.');
    }
    if (isPartlyDelivered(order)) {
        throw httpError(400, 'Some suits of this order are already delivered. Cancel the remaining suits instead.');
    }

    const paymentsCount = await Payment.countDocuments({ order: order._id });
    if (paymentsCount > 0) {
        throw httpError(400, 'Cannot delete this order because it has payments recorded. Cancel this order instead.');
    }

    const wageCount = await WorkerLedger.countDocuments({ orderId: order._id });
    if (wageCount > 0) {
        throw httpError(400, 'Cannot delete this order because it has worker wage entries. Cancel this order instead.');
    }

    // Delete fabric images from Cloudinary
    if (order.suits && order.suits.length > 0) {
        for (let suit of order.suits) {
            if (suit.fabricImage && suit.fabricImage.publicId) {
                await deleteUploadedImage(suit.fabricImage.publicId);
            }
        }
    }

    await AuditLog.create({
        action: 'order.delete',
        entityType: 'Order',
        entityId: order._id,
        customer: order.customer,
        before: {
            orderNumber: order.orderNumber,
            netAmount: order.netAmount,
            totalAmount: order.totalAmount,
            orderStatus: order.orderStatus
        },
        after: null,
        reason: 'Order deleted',
        by: {
            userType: req.user?.role || 'admin',
            id: req.user?._id || null,
            name: req.user?.name || 'Admin'
        }
    });

    await order.deleteOne();
    res.status(200).json({ message: 'Order and associated fabric images deleted successfully' });
});

// 6. PUBLIC TRACK ORDER
const trackOrderPublic = catchAsync(async (req, res) => {
    const { orderNumber } = req.params;
    const phoneDigits = String(req.query.phone || '').replace(/\D/g, '');

    if (phoneDigits.length < 4) {
        throw httpError(400, 'Please enter the last 4 digits of the phone number used for this order');
    }

    const notFound = () => httpError(404, 'No order found. Please check the order number and the last 4 digits of your phone number.');

    let num = String(orderNumber).trim();
    if (num.toUpperCase().startsWith('BT-')) {
        num = num.slice(3);
    }
    const parsedNum = Number(num);
    if (!Number.isInteger(parsedNum) || parsedNum <= 0) {
        throw notFound();
    }

    const order = await Order.findOne({ orderNumber: parsedNum })
        .populate('customer', 'name phone')
        .populate('suits.wearer', 'name');

    const customerDigits = String(order?.customer?.phone || '').replace(/\D/g, '');
    if (!order || !customerDigits || customerDigits.slice(-4) !== phoneDigits.slice(-4)) {
        throw notFound();
    }

    res.status(200).json({
        orderNumber: order.orderNumber,
        bookingDate: order.bookingDate,
        deliveryDate: order.deliveryDate,
        orderStatus: order.orderStatus,
        customerName: order.customer?.name || 'Customer',
        suits: order.suits.map((s) => ({
            _id: s._id,
            fabricDetails: s.fabricDetails,
            wearerName: s.wearer?.name || order.customer?.name || 'Wearer',
            stitchingStatus: s.stitchingStatus,
            deliveredAt: s.deliveredAt,
            volumeNo: s.volumeNo
        }))
    });
});

// 4.1 UPDATE ORDER STATUS ONLY (admin). Does not touch prices, suits or payments.
const ORDER_STATUS_FLOW = {
    'Pending': ['In Progress', 'Completed', 'Cancelled'],
    'In Progress': ['Pending', 'Completed', 'Cancelled'],
    'Completed': ['In Progress', 'Cancelled'],
    'Delivered': [],
    'Cancelled': []
};
const REQUIRE_ALL_SUITS_STITCHED_FOR_COMPLETED = true;

const updateOrderStatus = catchAsync(async (req, res) => {
    const { orderStatus } = req.body;

    if (!orderStatus || !Object.keys(ORDER_STATUS_FLOW).includes(orderStatus)) {
        throw httpError(400, 'Invalid order status');
    }
    if (orderStatus === 'Delivered') {
        throw httpError(400, '"Delivered" can only be set from the delivery screen.');
    }
    if (orderStatus === 'Cancelled') {
        throw httpError(400, 'Order cancellation must be performed via /api/orders/:id/cancel');
    }

    const order = await Order.findById(req.params.id);
    if (!order) {
        throw httpError(404, 'Order not found');
    }

    if (order.orderStatus === orderStatus) {
        return res.status(200).json(order);
    }

    if (!ORDER_STATUS_FLOW[order.orderStatus].includes(orderStatus)) {
        throw httpError(400, `${order.orderStatus} orders cannot be changed to "${orderStatus}".`);
    }

    if (orderStatus === 'Completed' && REQUIRE_ALL_SUITS_STITCHED_FOR_COMPLETED) {
        const pending = order.suits.filter((s) => s.stitchingStatus !== 'Stitched').length;
        if (pending > 0) {
            throw httpError(400, `${pending} suit(s) are not stitched yet. Stitch / approve all suits before marking the order Completed.`);
        }
    }

    order.orderStatus = orderStatus;
    await order.save();

    const updated = await Order.findById(order._id)
        .populate('customer', customerFieldsFor(req.user))
        .populate('suits.wearer', customerFieldsFor(req.user))
        .populate('alterations.wearer', customerFieldsFor(req.user));

    res.status(200).json(updated);
});

// What the customer owes besides this order
const duesOfOthers = (state, rawOrders, orderId) => [
    ...(state.openingDue > 0 ? [{ amount: state.openingDue }] : []),
    ...getOpenOrders(state, rawOrders)
        .filter((o) => o.orderId !== String(orderId))
        .map((o) => ({ orderNumber: o.orderNumber, amount: o.balanceAmount }))
];

// 7.1.1 DELIVER ORDER & SETTLE PAYMENT / PREVIOUS DUES / CREDIT
const deliverOrder = catchAsync(async (req, res) => {
    const { id } = req.params;
    const {
        billReceived,
        duesReceived,
        duesAllocations,
        creditToUse,
        suitIds, // what is handed over now; leave both out for everything that is left
        alterationIds,
        paymentMethod = 'Cash',
        note = '',
        idempotencyKey,
        receivedAmount // legacy alias for billReceived
    } = req.body;

    const numBill = toMoney(billReceived !== undefined ? billReceived : receivedAmount, 'Bill received');
    const numDues = toMoney(duesReceived, 'Dues received');
    const numCredit = toMoney(creditToUse, 'Credit to use');

    const result = await runInTransaction(async (session) => {
        return withIdempotency(idempotencyKey, `order:deliver:${id}`, async () => {
            const order = await Order.findById(id).session(session);
            if (!order) {
                throw httpError(404, 'Order not found');
            }

            if (order.orderStatus === 'Delivered') {
                throw httpError(400, 'This order has already been delivered');
            }
            if (order.orderStatus === 'Cancelled') {
                throw httpError(400, 'A cancelled order cannot be delivered');
            }

            const selected = selectItems(order, { suitIds, alterationIds });
            const delivery = priceDelivery(order, selected);
            const deliveredValue = round2(sumDelivered(order) + delivery.amount);

            const now = new Date();
            const { customer, rawOrders, orders, payments } = await loadAccountData(order.customer, session);
            let state = computeState({ customer, orders, payments });
            // Payable for this order once these items are handed over, before today's payment
            const paidBefore = state.orders.find((o) => o.orderId === String(order._id))?.paidAmount || 0;
            const billDue = Math.max(0, round2(deliveredValue - paidBefore));
            const previousDues = duesOfOthers(state, rawOrders, order._id);

            // 1. DUES: allocate and create payments
            const duesAllocationsMade = [];
            let duesCreditCreated = 0;

            if (numDues > 0) {
                if (duesAllocations !== undefined && duesAllocations !== null && !Array.isArray(duesAllocations)) {
                    throw httpError(400, 'duesAllocations must be an array');
                }
                if (Array.isArray(duesAllocations) && duesAllocations.length > 0) {
                    const sum = duesAllocations.reduce((acc, a) => acc + toMoney(a.amount, 'Allocation amount'), 0);
                    if (Math.abs(sum - numDues) > 0.01) {
                        throw httpError(400, 'Explicit duesAllocations sum does not match duesReceived');
                    }

                    // Validate every allocation before creating any payments
                    let remainingOpeningDue = state.openingDue;
                    const remainingOrderDue = new Map(
                        state.orders.map((o) => [o.orderId, { balanceAmount: o.dueAmount, delivered: o.delivered }])
                    );
                    const rawOrderMap = new Map(rawOrders.map((o) => [String(o._id), o]));
                    const validatedAllocs = [];

                    for (const alloc of duesAllocations) {
                        const aAmt = toMoney(alloc.amount, 'Allocation amount');
                        if (aAmt <= 0) {
                            throw httpError(400, 'Each duesAllocation amount must be greater than zero');
                        }
                        const applyTo = alloc.applyTo || (alloc.orderId ? 'order' : null);
                        if (applyTo !== 'opening' && applyTo !== 'order') {
                            throw httpError(400, 'Each duesAllocation must specify applyTo as "opening" or "order"');
                        }

                        if (applyTo === 'opening') {
                            if (aAmt > remainingOpeningDue + 0.005) {
                                throw httpError(
                                    400,
                                    `Dues allocation (Rs ${aAmt}) exceeds remaining opening due (Rs ${round2(remainingOpeningDue)})`
                                );
                            }
                            remainingOpeningDue = round2(remainingOpeningDue - aAmt);
                            validatedAllocs.push({ applyTo: 'opening', amount: aAmt });
                        } else {
                            if (!alloc.orderId || !mongoose.Types.ObjectId.isValid(alloc.orderId)) {
                                throw httpError(400, 'Valid orderId is required for order dues allocation');
                            }
                            const targetId = String(alloc.orderId);
                            if (targetId === String(order._id)) {
                                throw httpError(
                                    400,
                                    'Dues allocation cannot target the current order being delivered; use billReceived instead'
                                );
                            }
                            const targetRaw = rawOrderMap.get(targetId);
                            const targetState = remainingOrderDue.get(targetId);
                            if (!targetRaw || !targetState) {
                                throw httpError(400, `Order ${targetId} does not belong to this customer`);
                            }
                            if (targetRaw.orderStatus === 'Cancelled') {
                                throw httpError(400, `Cannot allocate dues to cancelled order #BT-${targetRaw.orderNumber}`);
                            }
                            if (!targetState.delivered) {
                                throw httpError(400, `Cannot allocate dues to undelivered order #BT-${targetRaw.orderNumber}`);
                            }
                            if (aAmt > targetState.balanceAmount + 0.005) {
                                throw httpError(
                                    400,
                                    `Dues allocation (Rs ${aAmt}) exceeds balance (Rs ${targetState.balanceAmount}) for order #BT-${targetRaw.orderNumber}`
                                );
                            }
                            targetState.balanceAmount = round2(targetState.balanceAmount - aAmt);
                            validatedAllocs.push({
                                applyTo: 'order',
                                orderId: targetRaw._id,
                                orderNumber: targetRaw.orderNumber,
                                amount: aAmt
                            });
                        }
                    }

                    for (const alloc of validatedAllocs) {
                        if (alloc.applyTo === 'opening') {
                            await createPayments(
                                [
                                    {
                                        customer: order.customer,
                                        order: null,
                                        kind: 'receipt',
                                        applyTo: 'opening',
                                        amount: alloc.amount,
                                        method: paymentMethod,
                                        source: 'delivery',
                                        date: now,
                                        note: note || 'Dues payment applied to opening due at delivery'
                                    }
                                ],
                                { user: req.user },
                                session
                            );
                            duesAllocationsMade.push({ applyTo: 'opening', amount: alloc.amount });
                        } else {
                            await createPayments(
                                [
                                    {
                                        customer: order.customer,
                                        order: alloc.orderId,
                                        kind: 'receipt',
                                        applyTo: 'order',
                                        amount: alloc.amount,
                                        method: paymentMethod,
                                        source: 'delivery',
                                        date: now,
                                        note: note || `Dues payment for order #BT-${alloc.orderNumber} at delivery`
                                    }
                                ],
                                { user: req.user },
                                session
                            );
                            duesAllocationsMade.push({
                                applyTo: 'order',
                                orderId: alloc.orderId,
                                orderNumber: alloc.orderNumber,
                                amount: alloc.amount
                            });
                        }
                    }
                } else {
                    const duesAlloc = allocateDues(numDues, state, { excludeOrderId: String(order._id) });
                    for (const alloc of duesAlloc.allocations) {
                        await createPayments(
                            [
                                {
                                    customer: order.customer,
                                    order: alloc.orderId || null,
                                    kind: 'receipt',
                                    applyTo: alloc.applyTo,
                                    amount: alloc.amount,
                                    method: paymentMethod,
                                    source: 'delivery',
                                    date: now,
                                    note: note || (alloc.orderId ? `Dues payment for order ${alloc.orderId} at delivery` : 'Dues payment for opening balance')
                                }
                            ],
                            { user: req.user },
                            session
                        );
                        duesAllocationsMade.push(alloc);
                    }
                    if (duesAlloc.leftover > 0) {
                        duesCreditCreated = duesAlloc.leftover;
                        await createPayments(
                            [
                                {
                                    customer: order.customer,
                                    order: null,
                                    kind: 'receipt',
                                    applyTo: 'credit',
                                    amount: duesAlloc.leftover,
                                    method: paymentMethod,
                                    source: 'delivery',
                                    date: now,
                                    note: note ? `${note} (excess dues to credit)` : 'Excess dues payment retained as customer credit'
                                }
                            ],
                            { user: req.user },
                            session
                        );
                    }
                }
                // Refresh state
                state = computeState(await loadAccountData(order.customer, session));
            }

            // 2. CREDIT: apply to current order
            if (numCredit > 0) {
                if (numCredit > state.credit) {
                    throw httpError(400, `Credit to use (Rs ${numCredit}) exceeds available credit (Rs ${state.credit})`);
                }
                const currentOrderEntry = state.orders.find((o) => o.orderId === String(order._id));
                const remBal = currentOrderEntry ? currentOrderEntry.balanceAmount : order.balanceAmount;
                if (numCredit > remBal) {
                    throw httpError(400, `Credit to use (Rs ${numCredit}) exceeds order balance (Rs ${remBal})`);
                }

                await createPayments(
                    [
                        {
                            customer: order.customer,
                            order: order._id,
                            kind: 'credit_applied',
                            applyTo: 'order',
                            amount: numCredit,
                            method: 'Credit',
                            source: 'delivery',
                            date: now,
                            note: 'Credit applied at delivery'
                        }
                    ],
                    { user: req.user },
                    session
                );
                // Refresh state
                state = computeState(await loadAccountData(order.customer, session));
            }

            // 3. BILL: receive payment for this order
            let billApplied = 0;
            let billCreditCreated = 0;

            if (numBill > 0) {
                const currentOrderEntry = state.orders.find((o) => o.orderId === String(order._id));
                const remainingBill = currentOrderEntry ? currentOrderEntry.balanceAmount : order.balanceAmount;
                billApplied = Math.min(numBill, remainingBill);
                billCreditCreated = round2(numBill - billApplied);

                if (billApplied > 0) {
                    await createPayments(
                        [
                            {
                                customer: order.customer,
                                order: order._id,
                                kind: 'receipt',
                                applyTo: 'order',
                                amount: billApplied,
                                method: paymentMethod,
                                source: 'delivery',
                                date: now,
                                note: note || `Bill payment on delivery for #BT-${order.orderNumber}`
                            }
                        ],
                        { user: req.user },
                        session
                    );
                }

                if (billCreditCreated > 0) {
                    await createPayments(
                        [
                            {
                                customer: order.customer,
                                order: null,
                                kind: 'receipt',
                                applyTo: 'credit',
                                amount: billCreditCreated,
                                method: paymentMethod,
                                source: 'delivery',
                                date: now,
                                note: note ? `${note} (overpayment on bill)` : `Excess bill payment retained as credit (#BT-${order.orderNumber})`
                            }
                        ],
                        { user: req.user },
                        session
                    );
                }
            }

            // 4. Record the hand-over. The order itself is Delivered only when nothing is left.
            const wearerIds = selected.map(({ item }) => item.wearer).filter(Boolean);
            const wearers = await Customer.find({ _id: { $in: wearerIds } }).select('name').session(session).lean();
            const nameById = new Map(wearers.map((w) => [String(w._id), w.name]));
            const items = selected.map(({ itemType, item }, i) => ({
                itemType,
                itemId: item._id,
                suitNumber: item.suitNumber || '',
                label: labelOf(itemType, item),
                wearer: item.wearer || order.customer,
                wearerName: nameById.get(String(item.wearer)) || customer.name,
                amount: delivery.amounts[i]
            }));
            selected.forEach(({ item }) => { item.deliveredAt = now; });
            order.deliveries.push({ date: now, amount: delivery.amount, items, by: actorFrom(req.user).name });

            if (delivery.isFinal) {
                order.orderStatus = 'Delivered';
                order.deliveredAt = now;
            } else if (order.orderStatus === 'Pending') {
                order.orderStatus = 'In Progress';
            }
            order.deliveredBy = actorFrom(req.user);
            order.receivedAtDelivery = {
                amount: round2((Number(order.receivedAtDelivery?.amount) || 0) + numBill),
                date: now,
                paymentMethod: toText(paymentMethod, 30) || 'Cash'
            };

            await order.save({ session });

            // 5. Recalculate customer
            const finalAccount = await recalculateCustomer(order.customer, session);
            const freshOrders = await Order.find({ customer: order.customer }).session(session).lean();
            const finalOpenOrders = getOpenOrders(finalAccount, freshOrders);

            const updatedOrder = await Order.findById(order._id)
                .populate('customer', customerFieldsFor(req.user))
                .session(session);

            const orderDueNow = updatedOrder.dueAmount;
            const remainingItems = pendingItems(updatedOrder).length;
            const advanceHeld = Math.max(0, round2(updatedOrder.paidAmount - deliveredValue)); // kept for the next suits
            const creditCreated = round2(duesCreditCreated + billCreditCreated);

            // 6. Keep the slip of this hand-over
            const slip = {
                totalBill: updatedOrder.netAmount,
                paidBefore,
                creditUsed: numCredit,
                received: round2(numBill + numDues),
                duesReceived: numDues,
                creditCreated,
                paymentMethod: toText(paymentMethod, 30) || 'Cash',
                balance: orderDueNow,
                remainingItems,
                advanceHeld,
                previousDues,
                previousDuesLeft: round2(duesOfOthers(finalAccount, freshOrders, order._id).reduce((sum, d) => sum + d.amount, 0))
            };
            const last = updatedOrder.deliveries.length - 1;
            await Order.updateOne({ _id: order._id }, { $set: { [`deliveries.${last}.slip`]: slip } }, { session });
            updatedOrder.deliveries[last].slip = slip;

            return {
                message: delivery.isFinal ? 'Order delivered' : `${selected.length} item(s) delivered, ${remainingItems} still to deliver`,
                order: updatedOrder,
                allocations: {
                    bill: {
                        received: numBill,
                        applied: billApplied,
                        remaining: orderDueNow
                    },
                    dues: duesAllocationsMade,
                    credit: {
                        used: numCredit,
                        created: creditCreated
                    }
                },
                deliveryBreakdown: {
                    items,
                    deliveryAmount: delivery.amount,
                    paidBefore,
                    isFinal: delivery.isFinal,
                    remainingItems,
                    orderBalance: updatedOrder.balanceAmount,
                    advanceHeld,
                    billDue,
                    creditUsed: numCredit,
                    billPaidNow: billApplied,
                    orderUdhaarRemaining: orderDueNow,
                    duesReceived: numDues,
                    duesAllocations: duesAllocationsMade,
                    creditCreated,
                    newKhataBalance: finalAccount.khataBalance,
                    newDuesBalance: finalAccount.dues,
                    newCreditBalance: finalAccount.credit
                },
                account: {
                    khataBalance: finalAccount.khataBalance,
                    duesBalance: finalAccount.dues,
                    creditBalance: finalAccount.credit,
                    openingDue: finalAccount.openingDue
                },
                openOrders: finalOpenOrders,
                khataBalance: finalAccount.khataBalance
            };
        }, session);
    });

    res.status(200).json(result);
});

// 7.1 CANCEL ORDER (Admin only: refund cash or create credit)
const cancelOrder = catchAsync(async (req, res) => {
    const { id } = req.params;
    const { reason, refund = {}, idempotencyKey } = req.body;

    const cleanReason = String(reason || '').trim();
    if (cleanReason.length < 3 || cleanReason.length > 300) {
        throw httpError(400, 'A cancellation reason between 3 and 300 characters is required');
    }

    const result = await runInTransaction(async (session) => {
        return withIdempotency(idempotencyKey, `order:cancel:${id}`, async () => {
            const order = await Order.findById(id).session(session);
            if (!order) {
                throw httpError(404, 'Order not found');
            }

            if (order.orderStatus === 'Delivered') {
                throw httpError(400, 'Delivered orders cannot be cancelled');
            }
            if (order.orderStatus === 'Cancelled') {
                throw httpError(400, 'Order is already cancelled');
            }

            // Partly delivered: only the suits still with us are cancelled. The delivered ones stay billed,
            // so only money beyond their value goes back.
            const closing = isPartlyDelivered(order);
            const paidAmt = closing
                ? Math.max(0, round2((Number(order.paidAmount) || 0) - sumDelivered(order)))
                : Number(order.paidAmount) || 0;
            const mode = refund.mode || 'none';

            if (paidAmt > 0) {
                if (mode !== 'cash' && mode !== 'credit') {
                    throw httpError(400, 'Order has payments: refund mode ("cash" or "credit") is required');
                }
                if (mode === 'cash') {
                    await createPayments(
                        [
                            {
                                customer: order.customer,
                                order: order._id,
                                kind: 'refund',
                                applyTo: 'order',
                                amount: paidAmt,
                                method: refund.method || 'Cash',
                                source: 'cancel',
                                note: refund.note || `Cash refund on order cancellation (#BT-${order.orderNumber})`
                            }
                        ],
                        { user: req.user },
                        session
                    );
                } else if (mode === 'credit') {
                    await createPayments(
                        [
                            {
                                customer: order.customer,
                                order: order._id,
                                kind: 'credit_created',
                                applyTo: 'order',
                                amount: paidAmt,
                                method: 'Credit',
                                source: 'cancel',
                                note: refund.note || `Customer credit created from cancelled order #BT-${order.orderNumber}`
                            }
                        ],
                        { user: req.user },
                        session
                    );
                }
            } else if (mode !== 'none') {
                throw httpError(400, 'Refund mode must be "none" when no payments have been received');
            }

            const previousStatus = order.orderStatus;
            const wageFilter = { orderId: order._id };
            if (closing) {
                const left = pendingItems(order);
                const wearers = await Customer.find({ _id: { $in: left.map(({ item }) => item.wearer).filter(Boolean) } })
                    .select('name').session(session).lean();
                wageFilter.suitId = { $in: left.map(({ item }) => String(item._id)) };
                order.cancelledItems.push(...left.map(({ itemType, item }) => ({
                    itemType,
                    suitNumber: item.suitNumber || '',
                    label: labelOf(itemType, item),
                    wearerName: wearers.find((w) => String(w._id) === String(item.wearer))?.name || '',
                    price: Number(item.price) || 0
                })));
                left.forEach(({ itemType, item }) => (itemType === 'suit' ? order.suits : order.alterations).pull(item._id));

                order.netAmount = sumDelivered(order);
                order.totalAmount = order.netAmount;
                order.subtotal = round2([...order.suits, ...order.alterations].reduce((sum, i) => sum + (Number(i.price) || 0), 0));
                order.discountAmount = Math.max(0, round2(order.subtotal - order.netAmount));
                order.orderStatus = 'Delivered';
                order.deliveredAt = order.deliveries[order.deliveries.length - 1].date;
            } else {
                order.orderStatus = 'Cancelled';
                order.cancelledAt = new Date();
                order.cancelledBy = actorFrom(req.user);
            }
            order.cancelReason = cleanReason;

            await order.save({ session });
            const newAccount = await recalculateCustomer(order.customer, session);

            // Check wages
            const wageEntriesCount = await WorkerLedger.countDocuments(wageFilter).session(session);
            const warnings = wageEntriesCount > 0 ? [`Wages for ${wageEntriesCount} suit(s) were already credited and were not reversed.`] : [];

            await AuditLog.create(
                [
                    {
                        action: 'order.cancel',
                        entityType: 'Order',
                        entityId: order._id,
                        customer: order.customer,
                        before: { orderStatus: previousStatus, paidAmount: paidAmt },
                        after: { orderStatus: order.orderStatus, refunded: paidAmt },
                        reason: cleanReason,
                        by: {
                            userType: req.user?.role || 'admin',
                            id: req.user?._id || null,
                            name: req.user?.name || 'Admin'
                        }
                    }
                ],
                { session }
            );

            const updatedOrder = await Order.findById(order._id)
                .populate('customer', customerFieldsFor(req.user))
                .session(session);

            return {
                message: closing ? 'Remaining suits cancelled' : 'Order cancelled successfully',
                order: updatedOrder,
                account: {
                    khataBalance: newAccount.khataBalance,
                    duesBalance: newAccount.dues,
                    creditBalance: newAccount.credit,
                    openingDue: newAccount.openingDue
                },
                warnings
            };
        }, session);
    });

    res.status(200).json(result);
});

// 7.2 REFUND CANCELLED ORDER (Admin only: for legacy cancelled orders with paidAmount > 0)
const refundCancelledOrder = catchAsync(async (req, res) => {
    const { id } = req.params;
    const { mode = 'cash', method = 'Cash', note = '', idempotencyKey } = req.body;

    if (mode !== 'cash' && mode !== 'credit') {
        throw httpError(400, 'Refund mode must be "cash" or "credit"');
    }

    const result = await runInTransaction(async (session) => {
        return withIdempotency(idempotencyKey, `order:refund:${id}`, async () => {
            const order = await Order.findById(id).session(session);
            if (!order) {
                throw httpError(404, 'Order not found');
            }

            if (order.orderStatus !== 'Cancelled') {
                throw httpError(400, 'Refund endpoint is only for cancelled orders');
            }

            const paidAmt = Number(order.paidAmount) || 0;
            if (paidAmt <= 0) {
                throw httpError(400, 'Order has no paid amount to refund');
            }

            if (mode === 'cash') {
                await createPayments(
                    [
                        {
                            customer: order.customer,
                            order: order._id,
                            kind: 'refund',
                            applyTo: 'order',
                            amount: paidAmt,
                            method: method || 'Cash',
                            source: 'refund',
                            note: note || `Cash refund on cancelled order #BT-${order.orderNumber}`
                        }
                    ],
                    { user: req.user },
                    session
                );
            } else {
                await createPayments(
                    [
                        {
                            customer: order.customer,
                            order: order._id,
                            kind: 'credit_created',
                            applyTo: 'order',
                            amount: paidAmt,
                            method: 'Credit',
                            source: 'refund',
                            note: note || `Credit created from cancelled order #BT-${order.orderNumber}`
                        }
                    ],
                    { user: req.user },
                    session
                );
            }

            const newAccount = await recalculateCustomer(order.customer, session);

            await AuditLog.create(
                [
                    {
                        action: 'order.refund',
                        entityType: 'Order',
                        entityId: order._id,
                        customer: order.customer,
                        before: { paidAmount: paidAmt },
                        after: { paidAmount: 0 },
                        reason: note || 'Refund on cancelled order',
                        by: {
                            userType: req.user?.role || 'admin',
                            id: req.user?._id || null,
                            name: req.user?.name || 'Admin'
                        }
                    }
                ],
                { session }
            );

            const updatedOrder = await Order.findById(order._id)
                .populate('customer', customerFieldsFor(req.user))
                .session(session);

            return {
                message: 'Refund processed successfully',
                order: updatedOrder,
                account: {
                    khataBalance: newAccount.khataBalance,
                    duesBalance: newAccount.dues,
                    creditBalance: newAccount.credit,
                    openingDue: newAccount.openingDue
                }
            };
        }, session);
    });

    res.status(200).json(result);
});

module.exports = {
    createOrder,
    getAllOrders,
    getOrderById,
    getCustomerOrders,
    updateOrder,
    addOrderPayment,
    getOrderPayments,
    deleteOrder,
    trackOrderPublic,
    updateOrderStatus,
    deliverOrder,
    cancelOrder,
    refundCancelledOrder
};