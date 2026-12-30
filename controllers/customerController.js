const Customer = require('../models/Customer');
const Order = require('../models/Order');
const CustomerLedger = require('../models/CustomerLedger');
const Payment = require('../models/Payment');
const AuditLog = require('../models/AuditLog');
const asyncHandler = require('../middleware/asyncHandler');
const httpError = require('../utils/httpError');
const { getImageMetadata, deleteUploadedImage } = require('../config/cloudinary'); 
const jwt = require('jsonwebtoken');
const { customerFieldsFor } = require('../utils/customerFields');
const { runInTransaction } = require('../utils/withTransaction');
const { toMoney, round2 } = require('../utils/orderPricing');
const { Counter, nextSeq } = require('../models/Counter');
const { computeState, allocateDues, buildStatement } = require('../services/accountingCore');
const { HEAD_CONTACT_FIELDS } = require('../services/familyService');
const {
    loadAccountData,
    recalculateCustomer,
    createPayments,
    assertAccountSane,
    getOpenOrders,
    withIdempotency,
    toCoreOrder
} = require('../services/accountingService');

// A subset of what workers may see, so it is safe for every signed-in user
const CONTACT_FIELDS = 'customerNumber name phone whatsapp address city familyHead familyNumber relation';

// Token generate karne ka function
const generateToken = (id) => {
    return jwt.sign({ id }, process.env.JWT_SECRET, {
        expiresIn: '30d',
    });
};

// Helper: Ensure atomic customerNumber generation using Counter
const getNextCustomerNumber = async (session = null) => {
    const existingCount = await Counter.findById('customerNumber');
    if (!existingCount) {
        const lastCustomer = await Customer.findOne({ customerNumber: { $exists: true, $ne: null } })
            .sort({ customerNumber: -1 });
        const startSeq = lastCustomer?.customerNumber ? lastCustomer.customerNumber : 1000;
        await Counter.create([{ _id: 'customerNumber', seq: startSeq }]);
    }
    return await nextSeq('customerNumber', session);
};

// 1. CREATING CUSTOMER (With Profile Photo, Customer ID & WhatsApp)
const createCustomer = asyncHandler(async (req, res) => {
    let { name, phone, whatsapp, address, city, measurements, pin, cnic, stitchingPreferences } = req.body;

    if (typeof measurements === 'string') {
        try {
            measurements = JSON.parse(measurements);
        } catch (e) {
            console.error('Error parsing measurements:', e);
        }
    }

    if (typeof stitchingPreferences === 'string') {
        try {
            stitchingPreferences = JSON.parse(stitchingPreferences);
        } catch (e) {
            console.error('Error parsing stitchingPreferences:', e);
        }
    }

    // Check if customer already exists
    let cleanPhone = String(phone).trim();
    const digitsOnly = cleanPhone.replace(/\D/g, '');
    if (digitsOnly.length === 10 && digitsOnly.startsWith('3')) {
        cleanPhone = '0' + digitsOnly;
    } else if (digitsOnly.length === 12 && digitsOnly.startsWith('923')) {
        cleanPhone = '0' + digitsOnly.slice(2);
    } else if (digitsOnly.length === 11 && digitsOnly.startsWith('03')) {
        cleanPhone = digitsOnly;
    }

    const withoutZero = cleanPhone.startsWith('0') ? cleanPhone.slice(1) : cleanPhone;
    const numVal = Number(withoutZero);

    const customerExists = await Customer.findOne({
        $or: [
            { phone: cleanPhone },
            { phone: withoutZero },
            ...(isNaN(numVal) ? [] : [{ phone: numVal }])
        ]
    });
    if (customerExists) {
        res.status(400);
        throw new Error('Customer with this phone number already exists');
    }

    // Profile Image handling
    let profileImage = { url: null, public_id: null };
    if (req.file) {
        const { imageUrl, imagePublicId } = getImageMetadata(req.file);
        profileImage = { url: imageUrl, public_id: imagePublicId };
    }

    // Auto-generate customerNumber
    const customerNumber = await getNextCustomerNumber();

    // Prepare measurements with Version 1 history
    let formattedMeasurements = [];
    if (Array.isArray(measurements) && measurements.length > 0) {
        formattedMeasurements = measurements.map(m => ({
            category: m.category,
            data: m.data || {},
            preferences: m.preferences || [],
            lastUpdated: new Date(),
            history: [{
                version: 1,
                data: m.data || {},
                preferences: m.preferences || [],
                notes: 'Initial measurement recorded at registration',
                recordedAt: new Date()
            }]
        }));
    }

    // Add new customer
    const customer = await Customer.create({ 
        customerNumber,
        name, 
        phone: cleanPhone, 
        whatsapp: whatsapp || '',
        address: address || '',
        city: city || '',
        measurements: formattedMeasurements, 
        stitchingPreferences: stitchingPreferences || {},
        pin, 
        profileImage,
        cnic
    });

    res.status(201).json(customer);
});

// 2. CUSTOMER LOGIN (Portal Ke Liye)
const loginCustomer = asyncHandler(async (req, res) => {
    const { phone, pin } = req.body;

    const cleanPhone = String(phone).trim();
    const digitsOnly = cleanPhone.replace(/\D/g, '');
    const withZero = digitsOnly.startsWith('0') ? digitsOnly : '0' + digitsOnly;
    const withoutZero = digitsOnly.startsWith('0') ? digitsOnly.slice(1) : digitsOnly;
    const numVal = Number(withoutZero);

    const customer = await Customer.findOne({
        $or: [
            { phone: cleanPhone },
            { phone: withZero },
            { phone: withoutZero },
            ...(isNaN(numVal) ? [] : [{ phone: numVal }])
        ]
    });

    if (customer && (await customer.matchPin(pin))) {
        res.json({
            _id: customer._id,
            customerNumber: customer.customerNumber,
            name: customer.name,
            phone: customer.phone,
            profileImage: customer.profileImage,
            token: generateToken(customer._id)
        });
    } else {
        res.status(401);
        throw new Error('Invalid phone number or PIN');
    }
});

// 3. GETTING ALL CUSTOMERS (Supports DB Pagination & Search)
const getCustomers = asyncHandler(async (req, res) => {
    const { page, limit, search } = req.query;

    let query = {};
    if (search && search.trim()) {
        const cleanSearch = search.trim();
        // Escape regex special characters
        const safeSearch = cleanSearch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const searchRegex = new RegExp(safeSearch, 'i');

        const orConditions = [
            { name: searchRegex },
            { phone: searchRegex },
            { whatsapp: searchRegex },
            { city: searchRegex },
            { address: searchRegex }
            
        ];
          if (req.user.role === 'admin') {
            orConditions.push({ cnic: searchRegex });
        }
        // 1. Customer Number search (handles "1001", "C-1001", "#C-1001", "#1001")
        const idMatch = cleanSearch.replace(/^[#cCsS\-\s]+/, '');
        const numId = Number(idMatch);
        if (!isNaN(numId) && numId > 0) {
            orConditions.push({ customerNumber: numId });
        }

        // 2. Flexible Phone Number Matching (digits with optional dashes/spaces/country codes)
        const digits = cleanSearch.replace(/\D/g, '');
        if (digits.length >= 3) {
            // Pattern to match digits separated by optional dash, space, or dot
            const flexPattern = digits.split('').join('[\\s\\-\\.]*');
            orConditions.push({ phone: new RegExp(flexPattern, 'i') });
            orConditions.push({ whatsapp: new RegExp(flexPattern, 'i') });

            // If user typed with leading 0 (e.g., 03001234567), also match without leading 0 (3001234567)
            if (digits.startsWith('0')) {
                const noZero = digits.replace(/^0+/, '');
                if (noZero.length >= 3) {
                    const noZeroPattern = noZero.split('').join('[\\s\\-\\.]*');
                    orConditions.push({ phone: new RegExp(noZeroPattern, 'i') });
                    orConditions.push({ whatsapp: new RegExp(noZeroPattern, 'i') });
                }
            } else if (digits.startsWith('92') && digits.length >= 5) {
                // If user typed country code 92300...
                const localDigits = '0' + digits.slice(2);
                const localPattern = localDigits.split('').join('[\\s\\-\\.]*');
                orConditions.push({ phone: new RegExp(localPattern, 'i') });
                orConditions.push({ whatsapp: new RegExp(localPattern, 'i') });
            } else {
                // If user typed without leading 0 (e.g., 3001234567), also match with leading 0
                const withZero = '0' + digits;
                const withZeroPattern = withZero.split('').join('[\\s\\-\\.]*');
                orConditions.push({ phone: new RegExp(withZeroPattern, 'i') });
                orConditions.push({ whatsapp: new RegExp(withZeroPattern, 'i') });
            }
        }

        // Family number ("F-101")
        const familyMatch = cleanSearch.match(/^#?f[-\s]?(\d+)$/i);
        if (familyMatch) orConditions.push({ familyNumber: Number(familyMatch[1]) });

        // Finding one person of a family brings the whole family
        const matches = await Customer.find({ $or: orConditions, familyNumber: { $ne: null } }).select('familyHead').lean();
        if (matches.length > 0) {
            const headIds = matches.map((m) => m.familyHead || m._id);
            orConditions.push({ _id: { $in: headIds } }, { familyHead: { $in: headIds } });
        }

        query.$or = orConditions;
    }

    // If page or limit is provided, perform database-level server-side pagination
    if (page || limit) {
        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(limit, 10) || 10);
        const skip = (currentPage - 1) * pageSize;

        const totalRecords = await Customer.countDocuments(query);
        const totalPages = Math.ceil(totalRecords / pageSize) || 1;

        const customers = await Customer.find(query)
            .select(customerFieldsFor(req.user))
            .populate('familyHead', HEAD_CONTACT_FIELDS)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(pageSize);

        return res.status(200).json({
            data: customers,
            pagination: {
                totalRecords,
                currentPage,
                totalPages,
                pageSize
            }
        });
    }

    // Otherwise every customer: contacts and pickers. view=contacts leaves out the sizes and
    // preferences, which are most of the data; view=sizes leaves out their old versions.
    const { view } = req.query;
    const customers = await Customer.find(query)
        .select(view === 'contacts' ? CONTACT_FIELDS : customerFieldsFor(req.user))
        .populate('familyHead', HEAD_CONTACT_FIELDS)
        .sort({ createdAt: -1 })
        .lean();
    if (view === 'sizes') {
        customers.forEach((c) => (c.measurements || []).forEach((m) => { delete m.history; }));
    }
    res.status(200).json(customers);
});

// 4. GETTING CUSTOMER BY ID
const getCustomerById = asyncHandler(async (req, res) => {
    const customer = await Customer.findById(req.params.id)
        .select(customerFieldsFor(req.user))
        .populate('familyHead', HEAD_CONTACT_FIELDS);
    if (!customer) {
        res.status(404);
        throw new Error('Customer not found');
    }
    res.status(200).json(customer);
});

// 5. UPDATING CUSTOMER (With Profile Photo & WhatsApp Update)
const updateCustomer = asyncHandler(async (req, res) => {
    let { name, phone, whatsapp, address, city, measurements, pin, cnic, stitchingPreferences, relation } = req.body;

    if (typeof measurements === 'string') {
        try {
            measurements = JSON.parse(measurements);
        } catch (e) {
            console.error('Error parsing measurements:', e);
        }
    }

    if (typeof stitchingPreferences === 'string') {
        try {
            stitchingPreferences = JSON.parse(stitchingPreferences);
        } catch (e) {
            console.error('Error parsing stitchingPreferences:', e);
        }
    }
    
    let customer = await Customer.findById(req.params.id);

    if (!customer) {
        res.status(404);
        throw new Error('Customer not found');
    }

    // Handle profile image update
    if (req.file) {
        if (customer.profileImage && customer.profileImage.public_id) {
            await deleteUploadedImage(customer.profileImage.public_id);
        }
        const { imageUrl, imagePublicId } = getImageMetadata(req.file);
        customer.profileImage = { url: imageUrl, public_id: imagePublicId };
    }

    customer.name = name !== undefined ? name : customer.name;
    if (phone !== undefined && phone !== null && String(phone).trim() !== '') {
        let cleanPhone = String(phone).trim();
        const digitsOnly = cleanPhone.replace(/\D/g, '');
        if (digitsOnly.length === 10 && digitsOnly.startsWith('3')) {
            cleanPhone = '0' + digitsOnly;
        } else if (digitsOnly.length === 12 && digitsOnly.startsWith('923')) {
            cleanPhone = '0' + digitsOnly.slice(2);
        } else if (digitsOnly.length === 11 && digitsOnly.startsWith('03')) {
            cleanPhone = digitsOnly;
        }
        customer.phone = cleanPhone;
    }
    customer.whatsapp = whatsapp !== undefined ? whatsapp : customer.whatsapp;
    customer.address = address !== undefined ? address : customer.address;
    customer.city = city !== undefined ? city : customer.city;
    customer.cnic = cnic !== undefined ? cnic : customer.cnic;
    if (relation !== undefined && customer.familyHead) customer.relation = relation;
    if (measurements) customer.measurements = measurements;
    if (stitchingPreferences !== undefined) customer.stitchingPreferences = stitchingPreferences;
    if (pin) customer.pin = pin;

    const updatedCustomer = await customer.save();
    res.status(200).json(updatedCustomer);
});

// 6. DELETING CUSTOMER (Business Rule 9: only if no orders, no payments, zero khata)
const deleteCustomer = asyncHandler(async (req, res) => {
    const customer = await Customer.findById(req.params.id);
    
    if (!customer) {
        throw httpError(404, 'Customer not found');
    }

    const orderCount = await Order.countDocuments({ customer: customer._id });
    if (orderCount > 0) {
        throw httpError(400, 'Cannot delete customer with existing orders');
    }

    if (await Customer.exists({ familyHead: customer._id })) {
        throw httpError(400, 'This customer is a family head. Change the head or make the members independent first.');
    }
    if (await Order.exists({ $or: [{ 'suits.wearer': customer._id }, { 'alterations.wearer': customer._id }] })) {
        throw httpError(400, 'Cannot delete: suits in the family orders are recorded for this person');
    }

    const paymentCount = await Payment.countDocuments({ customer: customer._id });
    if (paymentCount > 0) {
        throw httpError(400, 'Cannot delete customer with existing payment records');
    }

    const khata = Math.abs(Number(customer.khataBalance) || 0);
    if (khata > 0.01) {
        throw httpError(400, 'Cannot delete customer with a non-zero khata balance');
    }

    if (customer.profileImage && customer.profileImage.public_id) {
        await deleteUploadedImage(customer.profileImage.public_id);
    }

    await AuditLog.create({
        action: 'customer.delete',
        entityType: 'Customer',
        entityId: customer._id,
        customer: customer._id,
        before: {
            name: customer.name,
            phone: customer.phone,
            customerNumber: customer.customerNumber,
            khataBalance: customer.khataBalance
        },
        after: null,
        reason: 'Customer deleted',
        by: {
            userType: req.user?.role || 'admin',
            id: req.user?._id || null,
            name: req.user?.name || 'Admin'
        }
    });

    await customer.deleteOne();
    res.status(200).json({ message: 'Customer deleted successfully' });
});

// 7. SEARCHING CUSTOMER BY PHONE NUMBER
const searchCustomerByPhone = asyncHandler(async (req, res) => {
    const cleanPhone = String(req.params.phone).trim();
    const digitsOnly = cleanPhone.replace(/\D/g, '');
    const withZero = digitsOnly.startsWith('0') ? digitsOnly : '0' + digitsOnly;
    const withoutZero = digitsOnly.startsWith('0') ? digitsOnly.slice(1) : digitsOnly;
    const numVal = Number(withoutZero);

    const customer = await Customer.findOne({
        $or: [
            { phone: cleanPhone },
            { phone: withZero },
            { phone: withoutZero },
            ...(isNaN(numVal) ? [] : [{ phone: numVal }])
        ]
    });
    res.status(200).json(customer);
});

// 8. UPDATING MEASUREMENTS WITH AUTOMATIC VERSION HISTORY
const updateMeasurements = asyncHandler(async (req, res) => {
    const customer = await Customer.findById(req.params.id);

    if (!customer) {
        res.status(404);
        throw new Error('Customer not found');
    }

    let itemsToProcess = [];
    if (Array.isArray(req.body.measurements)) {
        itemsToProcess = req.body.measurements;
    } else if (Array.isArray(req.body)) {
        itemsToProcess = req.body;
    } else if (req.body.category && req.body.data) {
        itemsToProcess = [req.body];
    } else if (req.body.category) {
        itemsToProcess = [{ category: req.body.category, data: req.body.data || {}, notes: req.body.notes, preferences: req.body.preferences }];
    }

    if (itemsToProcess.length === 0) {
        res.status(400);
        throw new Error('Measurement category and data are required');
    }

    if (!customer.measurements) {
        customer.measurements = [];
    }

    for (const item of itemsToProcess) {
        const { category, data, preferences, notes } = item;
        if (!category) continue;

        const cleanData = data || {};

        let catIndex = customer.measurements.findIndex(
            m => m.category && m.category.toLowerCase() === category.toLowerCase()
        );

        if (catIndex > -1) {
            // Existing category -> Archive previous state into history
            const currentCat = customer.measurements[catIndex];
            const prevHistory = currentCat.history || [];
            const nextVersionNumber = prevHistory.length + 1;

            prevHistory.push({
                version: nextVersionNumber,
                data: currentCat.data || {},
                preferences: currentCat.preferences || [],
                notes: currentCat.notes || `Version ${nextVersionNumber}`,
                recordedAt: currentCat.lastUpdated || new Date()
            });

            customer.measurements[catIndex].data = cleanData;
            customer.measurements[catIndex].preferences = preferences || currentCat.preferences || [];
            if (notes !== undefined) customer.measurements[catIndex].notes = notes;
            customer.measurements[catIndex].lastUpdated = new Date();
            customer.measurements[catIndex].history = prevHistory;
        } else {
            // New category -> Create fresh
            customer.measurements.push({
                category,
                data: cleanData,
                preferences: preferences || [],
                notes: notes || '',
                lastUpdated: new Date(),
                history: []
            });
        }
    }

    await customer.save();
    res.status(200).json(customer);
});

// 8.1 DELETE MEASUREMENT CATEGORY
const deleteMeasurementCategory = asyncHandler(async (req, res) => {
    const { id, category } = req.params;
    const customer = await Customer.findById(id);

    if (!customer) {
        res.status(404);
        throw new Error('Customer not found');
    }

    if (!customer.measurements || customer.measurements.length === 0) {
        res.status(400);
        throw new Error('No measurements found for this customer');
    }

    const decodedCategory = decodeURIComponent(category).toLowerCase();
    customer.measurements = customer.measurements.filter(
        m => m.category && m.category.toLowerCase() !== decodedCategory
    );

    await customer.save();
    res.status(200).json({ 
        message: 'Measurement category deleted successfully', 
        measurements: customer.measurements 
    });
});

// 8.2 GET CUSTOMER DUES (Admin or canDeliverOrder ONLY - No CNIC, PIN or measurements)
const getCustomerDues = asyncHandler(async (req, res) => {
    const customerId = req.params.id;
    const { customer, rawOrders, orders, payments } = await loadAccountData(customerId);
    const state = computeState({ customer, orders, payments });
    const openOrders = getOpenOrders(state, rawOrders);

    res.status(200).json({
        customerId: customer._id,
        name: customer.name,
        account: {
            khataBalance: state.khataBalance,
            duesBalance: state.dues,
            creditBalance: state.credit,
            openingDue: state.openingDue
        },
        openOrders
    });
});

// Helper: Format statement entries for UI ledger & printing
const formatStatementEntries = (stmt, rawOrders, payments) => {
    const orderMap = new Map();
    rawOrders.forEach((o) => orderMap.set(String(o._id), o));

    return stmt.entries.map((e, idx) => {
        const ord = e.orderId ? orderMap.get(String(e.orderId)) : null;
        const pay = e.paymentId ? payments.find((p) => String(p._id) === e.paymentId) : null;
        const orderNumber = ord ? ord.orderNumber : null;
        const receiptNumber = pay ? pay.receiptNumber : null;
        const method = pay ? pay.method : (e.type === 'delivery' ? 'Cash' : null);
        const by = pay ? pay.createdBy?.name : (ord?.deliveredBy?.name || 'Admin');
        const amtStr = `Rs ${round2(e.amount).toLocaleString()}`;

        let description = e.description;
        if (!description) {
            if (e.type === 'delivery') {
                description = e.label
                    ? `#BT-${orderNumber || ''} delivered: ${e.label} — ${amtStr}`
                    : `Order #BT-${orderNumber || ''} delivered (bill Rs ${e.amount?.toLocaleString()})`;
            } else if (e.type === 'receipt:order') {
                if (ord?.orderStatus === 'Cancelled' || Math.abs(round2(e.delta)) < 0.01) {
                    description = `Advance payment received for #BT-${orderNumber || ''} — ${amtStr} (${receiptNumber ? `${receiptNumber}, ` : ''}${method || 'Cash'})`;
                } else {
                    description = `Payment received for #BT-${orderNumber || ''} (${receiptNumber || ''}, ${method || 'Cash'})`;
                }
            } else if (e.type === 'receipt:opening') {
                description = `Payment received for legacy opening due (${receiptNumber || ''}, ${method || 'Cash'})`;
            } else if (e.type === 'receipt:credit') {
                description = `Payment retained as customer credit (${receiptNumber || ''}, ${method || 'Cash'})`;
            } else if (e.type === 'credit_applied:order') {
                description = `Credit applied to #BT-${orderNumber || ''}`;
            } else if (e.type === 'credit_applied:opening') {
                description = 'Credit applied to opening due';
            } else if (e.type === 'credit_created:order') {
                description = `Credit created from cancelled order #BT-${orderNumber || ''} — ${amtStr}`;
            } else if (e.type === 'refund:order') {
                description = `Refund on cancelled order #BT-${orderNumber || ''} — ${amtStr} (${method || 'Cash'})`;
            } else if (e.type.startsWith('refund')) {
                description = `Refund issued — ${amtStr} (${method || 'Cash'})`;
            } else {
                description = `Transaction (${e.type})`;
            }
        }

        const delta = round2(e.delta);
        const balance = round2(e.balance);

        return {
            _id: pay?._id ? String(pay._id) : (e.orderId ? `${e.orderId}_${e.type}_${idx}` : `entry_${idx}_${new Date(e.date || Date.now()).getTime()}`),
            date: e.date,
            createdAt: e.date,
            type: e.type,
            orderId: e.orderId,
            orderNumber,
            receiptNumber,
            description,
            amount: round2(e.amount),
            method,
            by,
            delta,
            debit: Math.max(delta, 0),
            credit: Math.max(-delta, 0),
            balance,
            runningBalance: balance
        };
    });
};

// 9. GET FULL CUSTOMER PROFILE & METRIC INSIGHTS
const getCustomerProfile = asyncHandler(async (req, res) => {
    const customerId = req.params.id;
    const { customer, rawOrders, orders, payments } = await loadAccountData(customerId);
    const state = computeState({ customer, orders, payments });
    const openOrders = getOpenOrders(state, rawOrders);
    const stmt = buildStatement({ customer, orders, payments });

    // Khata Ledger Entries: live statement of payments & orders, fallback to archived legacy
    const liveLedger = formatStatementEntries(stmt, rawOrders, payments);
    const ledger = liveLedger.length > 0
        ? [...liveLedger].reverse()
        : await CustomerLedger.find({ customer: customerId }).sort({ date: -1, createdAt: -1 }).lean();

    let totalSpent = 0;
    let activeOrdersCount = 0;
    let latestActiveStatus = '';

    rawOrders.forEach((o) => {
        totalSpent += state.orders.find((s) => s.orderId === String(o._id))?.deliveredValue || 0;
        if (o.orderStatus !== 'Completed' && o.orderStatus !== 'Cancelled' && o.orderStatus !== 'Delivered') {
            activeOrdersCount++;
            if (!latestActiveStatus) {
                latestActiveStatus = o.orderStatus;
            }
        }
    });

    if (customer.familyHead) {
        customer.familyHead = await Customer.findById(customer.familyHead).select(HEAD_CONTACT_FIELDS).lean();
    }

    let latestMeasurementDate = null;
    if (customer.measurements && customer.measurements.length > 0) {
        const dates = customer.measurements.map((m) => new Date(m.lastUpdated).getTime()).filter((d) => !isNaN(d));
        if (dates.length > 0) {
            latestMeasurementDate = new Date(Math.max(...dates));
        }
    }

    const account = {
        khataBalance: state.khataBalance,
        duesBalance: state.dues,
        creditBalance: state.credit,
        openingDue: state.openingDue
    };

    const metricsData = {
        totalOrders: rawOrders.length,
        totalOrdersCount: rawOrders.length,
        totalSpent: round2(totalSpent),
        khataBalance: state.khataBalance,
        duesBalance: state.dues,
        creditBalance: state.credit,
        openingDue: state.openingDue,
        latestMeasurementDate,
        activeOrdersCount,
        latestOrderStatus: latestActiveStatus || 'No Active Orders',
        latestActiveStatus: latestActiveStatus || 'No Active Orders'
    };

    res.status(200).json({
        customer,
        orders: rawOrders,
        ledger,
        account,
        openOrders,
        metrics: metricsData,
        stats: metricsData
    });
});

// 10. GET CUSTOMER KHATA STATEMENT & LEDGER (Pure statement replay)
const getCustomerLedger = asyncHandler(async (req, res) => {
    const customerId = req.params.id;
    const { customer, rawOrders, orders, payments } = await loadAccountData(customerId);
    const state = computeState({ customer, orders, payments });
    const stmt = buildStatement({ customer, orders, payments });
    const openOrders = getOpenOrders(state, rawOrders);

    const entries = formatStatementEntries(stmt, rawOrders, payments);

    const lastBalance = entries.length > 0 ? entries[entries.length - 1].balance : (customer.legacyBalance || 0);
    if (Math.abs(lastBalance - (customer.khataBalance || 0)) > 0.01) {
        console.warn(`Customer ${customerId} statement balance (${lastBalance}) disagrees with cached khataBalance (${customer.khataBalance})`);
    }

    const archivedLedger = await CustomerLedger.find({ customer: customerId }).sort({ date: -1, createdAt: -1 }).lean();
    const voidedPayments = await Payment.find({ customer: customerId, status: 'voided' }).sort({ seq: -1 }).lean();

    res.status(200).json({
        customer: {
            _id: customer._id,
            name: customer.name,
            phone: customer.phone,
            customerNumber: customer.customerNumber
        },
        account: {
            khataBalance: state.khataBalance,
            duesBalance: state.dues,
            creditBalance: state.credit,
            openingDue: state.openingDue
        },
        entries,
        openOrders,
        voidedPayments,
        archivedLedger,
        khataBalance: state.khataBalance
    });
});

// 11. COUNTER SETTLEMENT (Oldest dues first, preferred order first, excess to credit)
const settleCustomerKhata = asyncHandler(async (req, res) => {
    const customerId = req.params.id;
    const { amount, method = 'Cash', note = '', orderId = null, idempotencyKey } = req.body;

    const numAmount = toMoney(amount, 'Settlement amount');
    if (numAmount <= 0) {
        throw httpError(400, 'Valid settlement amount greater than zero is required');
    }

    const result = await runInTransaction(async (session) => {
        return withIdempotency(idempotencyKey, `customer:settle:${customerId}`, async () => {
            const { customer, rawOrders, orders, payments } = await loadAccountData(customerId, session);
            const state = computeState({ customer, orders, payments });

            const { allocations, leftover } = allocateDues(numAmount, state, { preferOrderId: orderId });
            const paymentEntries = [];

            allocations.forEach((alloc) => {
                paymentEntries.push({
                    customer: customer._id,
                    order: alloc.orderId || null,
                    kind: 'receipt',
                    applyTo: alloc.applyTo,
                    amount: alloc.amount,
                    method: method || 'Cash',
                    source: 'settlement',
                    note: note || (alloc.orderId ? `Settlement for order ${alloc.orderId}` : 'Settlement for opening balance')
                });
            });

            if (leftover > 0) {
                paymentEntries.push({
                    customer: customer._id,
                    order: null,
                    kind: 'receipt',
                    applyTo: 'credit',
                    amount: leftover,
                    method: method || 'Cash',
                    source: 'settlement',
                    note: note ? `${note} (overpayment to credit)` : 'Overpayment retained as customer credit'
                });
            }

            await createPayments(paymentEntries, { user: req.user }, session);
            const newAccount = await recalculateCustomer(customerId, session);
            const openOrders = getOpenOrders(newAccount, rawOrders);

            return {
                message: 'Khata settled successfully',
                allocations,
                leftoverToCredit: leftover,
                account: {
                    khataBalance: newAccount.khataBalance,
                    duesBalance: newAccount.dues,
                    creditBalance: newAccount.credit,
                    openingDue: newAccount.openingDue
                },
                openOrders,
                khataBalance: newAccount.khataBalance
            };
        }, session);
    });

    res.status(200).json(result);
});

// 11.1 APPLY CREDIT (Non-cash: credit pool -> order or opening due)
const applyCustomerCredit = asyncHandler(async (req, res) => {
    const customerId = req.params.id;
    const { target, amount, idempotencyKey } = req.body;

    const numAmount = toMoney(amount, 'Credit amount');
    if (numAmount <= 0) {
        throw httpError(400, 'Amount must be greater than zero');
    }
    if (!target) {
        throw httpError(400, 'Target ("opening" or orderId) is required');
    }

    const result = await runInTransaction(async (session) => {
        return withIdempotency(idempotencyKey, `customer:apply-credit:${customerId}`, async () => {
            const { customer, rawOrders, orders, payments } = await loadAccountData(customerId, session);
            const state = computeState({ customer, orders, payments });

            if (numAmount > state.credit) {
                throw httpError(400, `Amount (Rs ${numAmount}) exceeds available credit (Rs ${state.credit})`);
            }

            let paymentDoc;
            if (target === 'opening') {
                if (numAmount > state.openingDue) {
                    throw httpError(400, `Amount exceeds opening due of Rs ${state.openingDue}`);
                }
                paymentDoc = {
                    customer: customer._id,
                    order: null,
                    kind: 'credit_applied',
                    applyTo: 'opening',
                    amount: numAmount,
                    method: 'Credit',
                    source: 'credit',
                    note: 'Applied credit to opening due'
                };
            } else {
                const targetOrder = state.orders.find((o) => o.orderId === String(target));
                if (!targetOrder || !targetOrder.delivered) {
                    throw httpError(400, 'Target order not found or not delivered yet');
                }
                if (numAmount > targetOrder.balanceAmount) {
                    throw httpError(400, `Amount exceeds order balance of Rs ${targetOrder.balanceAmount}`);
                }
                paymentDoc = {
                    customer: customer._id,
                    order: targetOrder.orderId,
                    kind: 'credit_applied',
                    applyTo: 'order',
                    amount: numAmount,
                    method: 'Credit',
                    source: 'credit',
                    note: `Applied credit to order balance`
                };
            }

            await createPayments([paymentDoc], { user: req.user }, session);
            const newAccount = await recalculateCustomer(customerId, session);
            assertAccountSane(newAccount);

            return {
                message: 'Credit applied successfully',
                account: {
                    khataBalance: newAccount.khataBalance,
                    duesBalance: newAccount.dues,
                    creditBalance: newAccount.credit,
                    openingDue: newAccount.openingDue
                },
                openOrders: getOpenOrders(newAccount, rawOrders)
            };
        }, session);
    });

    res.status(200).json(result);
});

// 11.2 REFUND CREDIT (Cash out from customer credit pool)
const refundCustomerCredit = asyncHandler(async (req, res) => {
    const customerId = req.params.id;
    const { amount, method = 'Cash', note = '', idempotencyKey } = req.body;

    const numAmount = toMoney(amount, 'Refund amount');
    if (numAmount <= 0) {
        throw httpError(400, 'Refund amount must be greater than zero');
    }

    const result = await runInTransaction(async (session) => {
        return withIdempotency(idempotencyKey, `customer:refund-credit:${customerId}`, async () => {
            const { customer, rawOrders, orders, payments } = await loadAccountData(customerId, session);
            const state = computeState({ customer, orders, payments });

            if (numAmount > state.credit) {
                throw httpError(400, `Refund amount (Rs ${numAmount}) exceeds available credit (Rs ${state.credit})`);
            }

            const paymentDoc = {
                customer: customer._id,
                order: null,
                kind: 'refund',
                applyTo: 'credit',
                amount: numAmount,
                method: method || 'Cash',
                source: 'refund',
                note: note || 'Refund from customer credit balance'
            };

            await createPayments([paymentDoc], { user: req.user }, session);
            const newAccount = await recalculateCustomer(customerId, session);
            assertAccountSane(newAccount);

            await AuditLog.create(
                [
                    {
                        action: 'customer.refund_credit',
                        entityType: 'Customer',
                        entityId: customer._id,
                        customer: customer._id,
                        before: { credit: state.credit },
                        after: { credit: newAccount.credit },
                        reason: note || 'Credit refund',
                        by: {
                            userType: req.user?.role || 'admin',
                            id: req.user?._id || null,
                            name: req.user?.name || 'Admin'
                        }
                    }
                ],
                { session }
            );

            return {
                message: 'Credit refunded successfully',
                account: {
                    khataBalance: newAccount.khataBalance,
                    duesBalance: newAccount.dues,
                    creditBalance: newAccount.credit,
                    openingDue: newAccount.openingDue
                },
                openOrders: getOpenOrders(newAccount, rawOrders)
            };
        }, session);
    });

    res.status(200).json(result);
});

// 12. QUICK LOOKUP KHATA BALANCE BY PHONE OR ID (Admin only)
const getCustomerKhataBalance = asyncHandler(async (req, res) => {
    const { identifier } = req.params;
    let customer;

    if (identifier.match(/^[0-9a-fA-F]{24}$/)) {
        customer = await Customer.findById(identifier).select('name customerNumber phone khataBalance duesBalance creditBalance');
    } else {
        const cleanPhone = String(identifier).trim();
        const digitsOnly = cleanPhone.replace(/\D/g, '');
        const withZero = digitsOnly.startsWith('0') ? digitsOnly : '0' + digitsOnly;
        const withoutZero = digitsOnly.startsWith('0') ? digitsOnly.slice(1) : digitsOnly;
        const numVal = Number(withoutZero);

        customer = await Customer.findOne({
            $or: [
                { phone: cleanPhone },
                { phone: withZero },
                { phone: withoutZero },
                ...(isNaN(numVal) ? [] : [{ phone: numVal }])
            ]
        }).select('name customerNumber phone khataBalance duesBalance creditBalance');
    }

    if (!customer) {
        throw httpError(404, 'Customer not found');
    }

    res.status(200).json({
        _id: customer._id,
        customerNumber: customer.customerNumber,
        name: customer.name,
        phone: customer.phone,
        khataBalance: customer.khataBalance || 0,
        duesBalance: customer.duesBalance || 0,
        creditBalance: customer.creditBalance || 0,
        openingDue: 0
    });
});

module.exports = { 
    createCustomer, 
    loginCustomer, 
    getCustomers, 
    getCustomerById, 
    updateCustomer, 
    deleteCustomer, 
    searchCustomerByPhone, 
    updateMeasurements,
    deleteMeasurementCategory,
    getCustomerDues,
    getCustomerProfile,
    getCustomerLedger,
    settleCustomerKhata,
    applyCustomerCredit,
    refundCustomerCredit,
    getCustomerKhataBalance
};