const Worker = require('../models/Worker');
const Order = require('../models/Order');
const Customer = require('../models/Customer');
const WorkerLedger = require('../models/WorkerLedger');
const WorkerPayment = require('../models/WorkerPayment');
const Expense = require('../models/Expense');
const Supplier = require('../models/Supplier');
const SupplierLedger = require('../models/SupplierLedger');
const Payment = require('../models/Payment');
const catchAsync = require('../middleware/asyncHandler');
const { getImageMetadata, deleteUploadedImage } = require('../config/cloudinary');
const { validatePassword } = require('./authController');
const { revokeSessions } = require('../utils/authTokens');
const escapeRegex = require('../utils/escapeRegex');
const httpError = require('../utils/httpError');
const { runInTransaction } = require('../utils/withTransaction');
const { toCoreOrder } = require('../services/accountingService');
const { deliveriesOf } = require('../services/accountingCore');
const { sumDelivered } = require('../utils/orderDelivery');

// 1. CREATE WORKER
const createWorker = catchAsync(async (req, res) => {
    const { name, phone, password, perSuitWage, advanceAmount, address, specialization, canCreateOrder, canDeliverOrder } = req.body;

    if (!name || !phone || !password || perSuitWage === undefined) {
        res.status(400);
        throw new Error('Name, phone, password, and per-suit wage are required');
    }

    const passwordError = validatePassword(password);
    if (passwordError) {
        res.status(400);
        throw new Error(passwordError);
    }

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

    const workerExists = await Worker.findOne({
        $or: [
            { phone: cleanPhone },
            { phone: withoutZero },
            ...(isNaN(numVal) ? [] : [{ phone: numVal }])
        ]
    });
    if (workerExists) {
        res.status(400);
        throw new Error('A worker with this phone number already exists');
    }

    let profileImage = { url: '', public_id: '' };
    if (req.file) {
        const { imageUrl, imagePublicId } = getImageMetadata(req.file);
        profileImage = { url: imageUrl, public_id: imagePublicId };
    }

    const worker = await Worker.create({
        name,
        phone: cleanPhone,
        password,
        profileImage,
        perSuitWage: Number(perSuitWage),
        advanceAmount: Number(advanceAmount) || 0,
        address,
        specialization,
        canCreateOrder: canCreateOrder === 'true' || canCreateOrder === true,
        canDeliverOrder: canDeliverOrder === 'true' || canDeliverOrder === true
    });

    if (worker.advanceAmount > 0) {
        await WorkerLedger.create({
            worker: worker._id,
            type: 'advance',
            amount: worker.advanceAmount,
            description: 'Initial Advance Balance',
            status: 'Pending',
            date: new Date()
        });
    }

    res.status(201).json({
        _id: worker._id,
        name: worker.name,
        phone: worker.phone,
        profileImage: worker.profileImage,
        perSuitWage: worker.perSuitWage,
        advanceAmount: worker.advanceAmount,
        address: worker.address,
        specialization: worker.specialization
    });
});

// 2. GET ALL WORKERS (Supports DB Pagination & Search)
const getWorkers = catchAsync(async (req, res) => {
    const { page, limit, search } = req.query;

    let query = {};
    if (search && search.trim()) {
        const cleanSearch = search.trim();
        const regex = new RegExp(escapeRegex(cleanSearch), 'i');
        const numSearch = Number(cleanSearch);

        query.$or = [
            { name: regex },
            { address: regex },
            { specialization: regex },
            { phone: regex }
        ];

        if (!isNaN(numSearch) && numSearch > 0) {
            query.$or.push({ phone: numSearch });
            const noLeading = cleanSearch.replace(/^0+/, '');
            if (noLeading && Number(noLeading)) {
                query.$or.push({ phone: Number(noLeading) });
            }
        }
    }

    if (page || limit) {
        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(limit, 10) || 10);
        const skip = (currentPage - 1) * pageSize;

        const totalRecords = await Worker.countDocuments(query);
        const totalPages = Math.ceil(totalRecords / pageSize) || 1;

        const workers = await Worker.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(pageSize);

        return res.status(200).json({
            data: workers,
            pagination: {
                totalRecords,
                currentPage,
                totalPages,
                pageSize
            }
        });
    }

    const workers = await Worker.find(query).sort({ createdAt: -1 });
    res.status(200).json(workers);
});

// 3. GET WORKER BY ID
const getWorkerById = catchAsync(async (req, res) => {
    const worker = await Worker.findById(req.params.id);
    if (!worker) {
        res.status(404);
        throw new Error('Worker not found');
    }
    res.status(200).json(worker);
});

// 4. UPDATE WORKER
const updateWorker = catchAsync(async (req, res) => {
    const worker = await Worker.findById(req.params.id);
    if (!worker) {
        res.status(404);
        throw new Error('Worker not found');
    }

    // advanceAmount is not editable here: it only changes through ledger entries (addWorkerAdvance)
    const { name, phone, password, perSuitWage, address, specialization, isActive, canCreateOrder, canDeliverOrder } = req.body;
   const wasActive = worker.isActive;
    let shouldRevokeSessions = false;
    // If the worker was just deactivated, invalidate any existing tokens too,
    // so they can't come back to life if the account is re-activated later.
    if (wasActive && worker.isActive === false) {
          shouldRevokeSessions = true;
    }
    worker.name = name || worker.name;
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
        worker.phone = cleanPhone;
    }
    worker.perSuitWage = perSuitWage !== undefined ? Number(perSuitWage) : worker.perSuitWage;
    worker.address = address !== undefined ? address : worker.address;
    worker.specialization = specialization !== undefined ? specialization : worker.specialization;
    worker.isActive = isActive !== undefined ? (isActive === 'true' || isActive === true) : worker.isActive;
    if (canCreateOrder !== undefined) {
        worker.canCreateOrder = canCreateOrder === 'true' || canCreateOrder === true;
    }
    if (canDeliverOrder !== undefined) {
        worker.canDeliverOrder = canDeliverOrder === 'true' || canDeliverOrder === true;
    }

    if (password && password.trim() !== '') {
        const passwordError = validatePassword(password);
        if (passwordError) {
            res.status(400);
            throw new Error(passwordError);
        }
        worker.password = password; // pre-save hook will hash it
        shouldRevokeSessions = true;
    }

    if (req.file) {
        // Delete old image from Cloudinary
        if (worker.profileImage && worker.profileImage.public_id) {
            await deleteUploadedImage(worker.profileImage.public_id);
        }
        const { imageUrl, imagePublicId } = getImageMetadata(req.file);
        worker.profileImage = { url: imageUrl, public_id: imagePublicId };
    }

    const updatedWorker = await worker.save();
    if (shouldRevokeSessions) {
          await revokeSessions(worker._id); // log this worker out everywhere, immediately
    }
    res.status(200).json(updatedWorker);
});

// 5. DELETE WORKER
const deleteWorker = catchAsync(async (req, res) => {
    const worker = await Worker.findById(req.params.id);
    if (!worker) {
        res.status(404);
        throw new Error('Worker not found');
    }

    const pendingEntries = await WorkerLedger.countDocuments({ worker: worker._id, status: 'Pending' });
    if (pendingEntries > 0) {
        throw httpError(400, `Cannot delete ${worker.name}: ${pendingEntries} wage/advance entries are still pending. Settle them first, or mark this worker inactive.`);
    }

    if (worker.profileImage && worker.profileImage.public_id) {
        await deleteUploadedImage(worker.profileImage.public_id);
    }

    await worker.deleteOne();
    await revokeSessions(worker._id);
    res.status(200).json({ message: 'Worker deleted successfully' });
});

// 6. GET WORKER DASHBOARD DATA (Supports On-demand Tab Querying & Server-Side Pagination)
const getWorkerDashboard = catchAsync(async (req, res) => {
    const workerId = req.user._id;
    const { tab, page, limit, search } = req.query;

    const worker = await Worker.findById(workerId);
    if (!worker) {
        res.status(404);
        throw new Error('Worker profile not found');
    }

    // First a light list of this karigar's suits: enough to count, search and pick one page
    const orders = await Order.find({
        $or: [
            { 'suits.assignedWorker': workerId },
            { 'suits.stitching.assignedWorker': workerId }
        ]
    })
        .select('orderNumber customer suits._id suits.suitNumber suits.fabricDetails suits.wearer suits.assignedWorker suits.stitching.assignedWorker suits.stitchingStatus')
        .populate('customer', 'name')
        .populate('suits.wearer', 'name')
        .sort({ bookingDate: -1, createdAt: -1 })
        .lean();

    const suitNumberOf = (order, suit, index) =>
        suit.suitNumber || (order.orderNumber ? `BT-${order.orderNumber}-${index + 1}` : `BT-${index + 1}`);

    const allAssigned = [];
    const allInspection = [];
    const allRework = [];
    const allStitched = [];
    const listOf = {
        'Stitched': allStitched,
        'Submitted for Inspection': allInspection,
        'Rework Required': allRework
    };

    orders.forEach((order) => {
        order.suits.forEach((suit, index) => {
            const isAssigned = [suit.assignedWorker, suit.stitching?.assignedWorker]
                .some((id) => id && String(id) === String(workerId));
            if (!isAssigned) return;
            (listOf[suit.stitchingStatus] || allAssigned).push({
                orderId: order._id,
                suitId: suit._id,
                index,
                orderNumber: order.orderNumber,
                suitNumber: suitNumberOf(order, suit, index),
                customerName: order.customer?.name || 'Unknown',
                wearerName: suit.wearer?.name || order.customer?.name || 'Unknown',
                fabricDetails: suit.fabricDetails
            });
        });
    });

    // Everything the job card needs, read only for the suits of the open page
    const loadSuits = async (rows) => {
        const fullOrders = await Order.find({ _id: { $in: rows.map((row) => row.orderId) } })
            .populate('customer')
            .populate('suits.wearer');
        const byId = new Map(fullOrders.map((order) => [String(order._id), order]));

        return rows.filter((row) => byId.get(String(row.orderId))?.suits[row.index]).map(({ orderId, index, suitNumber }) => {
            const order = byId.get(String(orderId));
            const suit = order.suits[index];
            const wearerObj = suit.wearer || order.customer;

            return {
                orderId: order._id,
                orderNumber: order.orderNumber,
                suitNumber,
                suitIndex: index + 1,
                totalSuitsInOrder: order.suits.length,
                bookingDate: order.bookingDate,
                deliveryDate: order.deliveryDate,
                customerName: order.customer?.name || 'Unknown',
                customerPhone: order.customer?.phone || '',
                suitId: suit._id,
                serviceType: suit.serviceType || 'Shalwar Qameez',
                customizations: suit.customizations || [],
                fabricDetails: suit.fabricDetails,
                volumeNo: suit.volumeNo,
                staticTags: suit.staticTags || [],
                customDesign: suit.customDesign || '',
                designImage: suit.designImage || '',
                fabricImage: suit.fabricImage,
                wearerName: suit.wearer?.name || order.customer?.name || 'Unknown',
                wearer: wearerObj,
                // A family member without a size must show no size, never the head's
                measurements: wearerObj?.measurements || [],
                stitchingPreferences: suit.wearer?.stitchingPreferences || order.customer?.stitchingPreferences || {},
                price: suit.price,
                stitchingStatus: suit.stitchingStatus,
                reworkNotes: suit.stitching?.reworkNotes || '',
                cutting: suit.cutting,
                stitching: suit.stitching,
                finishing: suit.finishing
            };
        });
    };

    // Fetch all pending ledger entries for this worker
    const pendingEntries = await WorkerLedger.find({ worker: workerId, status: 'Pending' });
    let totalStitched = 0;
    let totalEarnings = 0;
    let advanceTaken = 0;

    pendingEntries.forEach(entry => {
        if (entry.type === 'suit') {
            totalStitched++;
            totalEarnings += entry.amount;
        } else if (entry.type === 'advance') {
            advanceTaken += entry.amount;
        }
    });

    const balanceDue = totalEarnings - advanceTaken;

    // Search filter
    const applySearch = (list) => {
        if (!search || !search.trim()) return list;
        const q = search.trim().toLowerCase();
        const cleanQ = q.replace(/^#/, '').replace(/^bt[-\s]?/i, '');
        return list.filter(item => {
            const suitIdStr = (item.suitNumber || '').toLowerCase();
            const orderNumStr = (item.orderNumber || '').toString().toLowerCase();
            const customerName = (item.customerName || '').toLowerCase();
            const wearerName = (item.wearerName || '').toLowerCase();
            const fabric = (item.fabricDetails || '').toLowerCase();
            return suitIdStr.includes(q) || suitIdStr.includes(cleanQ) || orderNumStr === cleanQ || customerName.includes(q) || wearerName.includes(q) || fabric.includes(q);
        });
    };

    let selectedList = allAssigned;
    if (tab === 'inspection') selectedList = allInspection;
    else if (tab === 'rework') selectedList = allRework;
    else if (tab === 'completed') selectedList = allStitched;

    const filteredTabList = applySearch(selectedList);
    const currentPage = Math.max(1, parseInt(page, 10) || 1);
    const pageSize = Math.max(1, parseInt(limit, 10) || 10);
    const totalRecords = filteredTabList.length;
    const totalPages = Math.ceil(totalRecords / pageSize) || 1;
    const skip = (currentPage - 1) * pageSize;
    const pageRows = filteredTabList.slice(skip, skip + pageSize);
    // The job card also flips through this karigar's other suits of the same order
    const pageOrderIds = new Set(pageRows.map((row) => String(row.orderId)));
    const orderSuits = await loadSuits(
        [...allAssigned, ...allInspection, ...allRework, ...allStitched].filter((row) => pageOrderIds.has(String(row.orderId)))
    );
    const bySuitId = new Map(orderSuits.map((suit) => [String(suit.suitId), suit]));
    const paginatedSuits = pageRows.map((row) => bySuitId.get(String(row.suitId))).filter(Boolean);

    res.status(200).json({
        worker: {
            _id: worker._id,
            id: worker._id,
            name: worker.name,
            phone: worker.phone,
            profileImage: worker.profileImage,
            perSuitWage: worker.perSuitWage,
            advanceAmount: worker.advanceAmount,
            address: worker.address,
            specialization: worker.specialization,
            isActive: worker.isActive,
            canCreateOrder: Boolean(worker.canCreateOrder),
            canDeliverOrder: Boolean(worker.canDeliverOrder)
        },
        stats: {
            totalStitched,
            totalEarnings,
            advanceTaken,
            balanceDue,
            assignedCount: allAssigned.length,
            inspectionCount: allInspection.length,
            reworkCount: allRework.length,
            completedCount: allStitched.length
        },
        activeTab: tab || 'assigned',
        suits: paginatedSuits,
        pagination: {
            totalRecords,
            currentPage,
            totalPages,
            pageSize
        },
        orderSuits
    });
});

// 7. WORKER SUBMITS SUIT FOR INSPECTION (NO LEDGER CREDIT YET)
const submitSuitForInspection = catchAsync(async (req, res) => {
    const { orderId, suitId } = req.params;

    const order = await Order.findById(orderId);
    if (!order) {
        res.status(404);
        throw new Error('Order not found');
    }

    const suit = order.suits.id(suitId);
    if (!suit) {
        res.status(404);
        throw new Error('Suit not found inside the order');
    }

    const workerId = req.user._id;
    const isAdmin = req.user.role === 'admin' || req.user.role !== 'worker';

    if (!isAdmin) {
        const isAssigned = (suit.assignedWorker && suit.assignedWorker.toString() === workerId.toString()) ||
                           (suit.stitching?.assignedWorker && suit.stitching.assignedWorker.toString() === workerId.toString());
        if (!isAssigned) {
            res.status(403);
            throw new Error('You are not assigned to stitch this suit');
        }
    }

    if (suit.stitchingStatus === 'Stitched') {
        res.status(400);
        throw new Error('Suit is already approved and stitched');
    }

    suit.stitchingStatus = 'Submitted for Inspection';
    if (!suit.stitching) suit.stitching = {};
    suit.stitching.status = 'Submitted for Inspection';
    
    // Cutting should also be marked completed if not already
    if (suit.cutting && suit.cutting.status !== 'Completed') {
        suit.cutting.status = 'Completed';
    }

    await order.save();

    res.status(200).json({ 
        message: 'Suit submitted for admin inspection successfully. Wage will be credited once approved by Admin.',
        suitId,
        stitchingStatus: suit.stitchingStatus
    });
});

// 7.1 ADMIN APPROVE SUIT (QUALITY CHECK PASSED -> RELEASE WAGE & UPDATE STATUS)
const adminApproveSuit = catchAsync(async (req, res) => {
    const { orderId, suitId } = req.params;

    const order = await Order.findById(orderId);
    if (!order) {
        res.status(404);
        throw new Error('Order not found');
    }

    if (['Delivered', 'Cancelled'].includes(order.orderStatus)) {
        res.status(400);
        throw new Error(`${order.orderStatus} orders are locked.`);
    }

    const suit = order.suits.id(suitId);
    if (!suit) {
        res.status(404);
        throw new Error('Suit not found inside the order');
    }

    if (suit.stitchingStatus === 'Stitched') {
        res.status(400);
        throw new Error('Suit is already approved');
    }

    // Suit must be assigned to a Karigar or Owner/Self before Pass & Stitched
    const workerId = suit.stitching?.assignedWorker || suit.assignedWorker;
    const isSelf = Boolean(suit.stitching?.isSelf);
    if (!isSelf && !workerId) {
        res.status(400);
        throw new Error('Please assign this suit to a Karigar or Owner/Self before marking it Pass & Stitched.');
    }

    suit.stitchingStatus = 'Stitched';
    if (!suit.stitching) suit.stitching = {};
    suit.stitching.status = 'Approved';
    suit.stitching.reworkNotes = '';
    suit.stitching.approvedAt = new Date();

    if (suit.cutting && suit.cutting.status !== 'Completed') {
        suit.cutting.status = 'Completed';
    }
    if (suit.finishing && suit.finishing.status !== 'Completed') {
        suit.finishing.status = 'Completed';
    }

    // If assigned to an external worker and not already credited
    if (!isSelf && workerId) {
        const existingEntry = await WorkerLedger.findOne({
            orderId: order._id,
            suitId: suit._id.toString(),
            type: 'suit'
        });

        if (!existingEntry) {
            const worker = await Worker.findById(workerId);
            const wageAmount = suit.stitching?.wage || (worker ? worker.perSuitWage : 0);

            if (worker && wageAmount > 0) {
                await WorkerLedger.create({
                    worker: workerId,
                    type: 'suit',
                    amount: wageAmount,
                    description: `QC Approved Suit: ${suit.fabricDetails} (Order #BT-${order.orderNumber})`,
                    orderId: order._id,
                    suitId: suit._id.toString(),
                    status: 'Pending'
                });
            }
        }
    }

    // Auto-complete order when all suits are stitched; move Pending -> In Progress on partial stitch
    const allStitched = order.suits.length > 0 && order.suits.every(s => s.stitchingStatus === 'Stitched');
    if (allStitched && !['Delivered', 'Cancelled'].includes(order.orderStatus)) {
        order.orderStatus = 'Completed';
    } else if (!allStitched && order.orderStatus === 'Pending') {
        order.orderStatus = 'In Progress';
    }

    await order.save();

    const updatedOrder = await Order.findById(orderId)
        .populate('customer')
        .populate('suits.wearer')
        .populate('alterations.wearer');

    res.status(200).json({ 
        message: 'Suit approved successfully! Wage credited to worker ledger.', 
        order: updatedOrder,
        suitId 
    });
});

// 7.2 ADMIN REJECT / REQUEST REWORK ON SUIT
const adminRejectSuit = catchAsync(async (req, res) => {
    const { orderId, suitId } = req.params;
    const { reworkNotes } = req.body;

    const order = await Order.findById(orderId);
    if (!order) {
        res.status(404);
        throw new Error('Order not found');
    }

    // Same lock as approval: a suit rejected here could never be approved again, so its wage would be lost
    if (['Delivered', 'Cancelled'].includes(order.orderStatus)) {
        throw httpError(400, `${order.orderStatus} orders are locked. The suit cannot be sent for rework.`);
    }

    const suit = order.suits.id(suitId);
    if (!suit) {
        res.status(404);
        throw new Error('Suit not found inside the order');
    }

    if (suit.deliveredAt) {
        throw httpError(400, 'This suit is already delivered. It cannot be sent for rework.');
    }

    suit.stitchingStatus = 'Rework Required';
    if (!suit.stitching) suit.stitching = {};
    suit.stitching.status = 'Rework Required';
    suit.stitching.reworkNotes = reworkNotes || 'Defect found during QC inspection. Please review and rectify.';

    // If an existing ledger entry was mistakenly created, remove it
    await WorkerLedger.deleteMany({
        orderId: order._id,
        suitId: suit._id.toString(),
        type: 'suit',
        status: 'Pending'
    });

    await order.save();

    const updatedOrder = await Order.findById(orderId)
        .populate('customer')
        .populate('suits.wearer')
        .populate('alterations.wearer');

    res.status(200).json({
        message: 'Suit sent back for rework/alteration. Worker notified.',
        order: updatedOrder,
        suitId
    });
});

// 7.3 DIRECT MARK SUIT AS STITCHED (Backward Compatible for Admin)
const markSuitAsStitched = catchAsync(async (req, res) => {
    const { orderId, suitId } = req.params;

    const order = await Order.findById(orderId);
    if (!order) {
        res.status(404);
        throw new Error('Order not found');
    }

    const suit = order.suits.id(suitId);
    if (!suit) {
        res.status(404);
        throw new Error('Suit not found inside the order');
    }

    let workerId = req.user._id;
    const isAdmin = req.user.role === 'admin' || req.user.role !== 'worker';

    if (isAdmin) {
        // Admin direct mark uses approval flow
        return adminApproveSuit(req, res);
    } else {
        // Worker must submit for inspection
        return submitSuitForInspection(req, res);
    }
});

// 8. ADMIN ASSIGN STAGE (CUTTING, STITCHING, FINISHING OR OWNER/SELF)
// 8. ADMIN ASSIGN STAGE (CUTTING, STITCHING, FINISHING OR OWNER/SELF)
const adminAssignStage = catchAsync(async (req, res) => {
    const { orderId, suitId } = req.params;
    const { stage, isSelf, workerId, wage, status } = req.body;

    const order = await Order.findById(orderId);
    if (!order) {
        res.status(404);
        throw new Error('Order not found');
    }

    if (['Delivered', 'Cancelled'].includes(order.orderStatus)) {
        res.status(400);
        throw new Error(`${order.orderStatus} orders are locked. Karigar assignment cannot be changed.`);
    }

    const suit = order.suits.id(suitId);
    if (!suit) {
        res.status(404);
        throw new Error('Suit not found');
    }

    if (suit.deliveredAt) {
        throw httpError(400, 'This suit is already delivered. Karigar assignment cannot be changed.');
    }

    const targetStage = stage || 'stitching';
    if (!['cutting', 'stitching', 'finishing'].includes(targetStage)) {
        res.status(400);
        throw new Error('Invalid stage');
    }

    if (!suit[targetStage]) {
        suit[targetStage] = {};
    }

    const isStitching = targetStage === 'stitching';

    // ---- Guards: stop wrong / repeated assignments ----
    if (isStitching) {
        if (suit.stitchingStatus === 'Stitched') {
            res.status(400);
            throw new Error('This suit is already stitched and approved. Assignment is locked.');
        }
        if (suit.stitchingStatus === 'Submitted for Inspection') {
            res.status(400);
            throw new Error('This suit is under QC inspection. Approve it or send it for rework before changing the karigar.');
        }
    }

    const wantsSelf = Boolean(isSelf);
    const wantsWorkerId = !wantsSelf && workerId ? String(workerId) : null;

    if (isStitching) {
        const currentWorkerId = suit.stitching.assignedWorker ? String(suit.stitching.assignedWorker) : null;
        const currentIsSelf = Boolean(suit.stitching.isSelf);
        const alreadyActive = suit.stitchingStatus !== 'Pending'; // Assigned or Rework Required

        if (wantsSelf && currentIsSelf && alreadyActive) {
            res.status(400);
            throw new Error('This suit is already assigned to Owner / Self.');
        }
        if (wantsWorkerId && currentWorkerId === wantsWorkerId && !currentIsSelf && alreadyActive) {
            res.status(400);
            throw new Error('This suit is already assigned to this karigar.');
        }
        if (!wantsSelf && !wantsWorkerId && !currentIsSelf && !currentWorkerId) {
            res.status(400);
            throw new Error('This suit is already unassigned.');
        }
    }

    // ---- Apply ----
    if (wantsSelf) {
        suit[targetStage].isSelf = true;
        suit[targetStage].assignedWorker = null;
        suit[targetStage].wage = 0;
        if (isStitching) {
            suit.assignedWorker = undefined;
            suit.stitchingStatus = 'Assigned';
            suit.stitching.status = 'Assigned';
        }
    } else if (wantsWorkerId) {
        const worker = await Worker.findById(wantsWorkerId);
        if (!worker) {
            res.status(404);
            throw new Error('Worker not found');
        }
        if (worker.isActive === false) {
            res.status(400);
            throw new Error('This worker is inactive and cannot be assigned work.');
        }
        suit[targetStage].isSelf = false;
        suit[targetStage].assignedWorker = wantsWorkerId;
        suit[targetStage].wage = wage !== undefined ? Number(wage) : worker.perSuitWage;
        if (isStitching) {
            suit.assignedWorker = wantsWorkerId;
            suit.stitchingStatus = 'Assigned';
            suit.stitching.status = 'Assigned';
        }
    } else {
        // Unassign
        suit[targetStage].isSelf = false;
        suit[targetStage].assignedWorker = null;
        suit[targetStage].wage = 0;
        if (isStitching) {
            suit.assignedWorker = undefined;
            suit.stitchingStatus = 'Pending';
            suit.stitching.status = 'Pending';
        }
    }

    if (status) {
        suit[targetStage].status = status;
        if (isStitching) {
            suit.stitchingStatus = status === 'Completed' ? 'Stitched' : status;
        }
    }

    await order.save();

    const updatedOrder = await Order.findById(orderId)
        .populate('customer')
        .populate('suits.wearer')
        .populate('alterations.wearer');

    res.status(200).json(updatedOrder);
});

// 8.1 ADMIN ASSIGN WORKER TO SUIT (LEGACY COMPATIBILITY)
const adminAssignWorker = catchAsync(async (req, res) => {
    const { orderId, suitId } = req.params;
    const { workerId, isSelf } = req.body;

    req.body.stage = 'stitching';
    req.body.isSelf = isSelf || (workerId === 'self');
    req.body.workerId = (workerId === 'self' || !workerId) ? null : workerId;

    return adminAssignStage(req, res);
});

const PKT_OFFSET_MS = 5 * 60 * 60 * 1000;

// Parse YYYY-MM-DD using explicit Asia/Karachi (UTC+5) day boundaries regardless of server TZ
const parseKarachiBoundary = (value, isEnd = false) => {
    if (!value) return null;
    const str = String(value).trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(str)) {
        const [y, m, d] = str.split('-').map(Number);
        const utcMs = isEnd
            ? Date.UTC(y, m - 1, d, 23, 59, 59, 999)
            : Date.UTC(y, m - 1, d, 0, 0, 0, 0);
        return new Date(utcMs - PKT_OFFSET_MS);
    }
    const parsed = new Date(str);
    return isNaN(parsed.getTime()) ? null : parsed;
};

// 8.2 SHOP FINANCIAL SUMMARY (OWNER PROFIT VS WORKER EXPENSES VS OWNER LABOR)
const getFinancialSummary = catchAsync(async (req, res) => {
    const { startDate, endDate } = req.query;

    const start = parseKarachiBoundary(startDate, false);
    const end = parseKarachiBoundary(endDate, true);

    // 1. Workshop & Booked Orders Stats (Non-Cancelled Orders — keeps AdminDashboard suit counts intact)
    const orderQuery = { orderStatus: { $ne: 'Cancelled' } };
    if (start || end) {
        orderQuery.bookingDate = {};
        if (start) orderQuery.bookingDate.$gte = start;
        if (end) orderQuery.bookingDate.$lte = end;
    }
    const period = {};
    if (start) period.$gte = start;
    if (end) period.$lte = end;
    const inDates = start || end ? { date: period } : {};

    // Nothing below depends on another result, so everything is read at the same time
    const [
        orders,
        handedOverOrders,
        activePipelineOrders,
        customerDuesAgg,
        cashByKind,
        wagesByStatus,
        pendingByWorker,
        shopExpenses,
        supplierTotals,
        supplierLedgerByType
    ] = await Promise.all([
        Order.find(orderQuery)
            .select('suits.assignedWorker suits.stitchingStatus suits.stitching.isSelf suits.stitching.assignedWorker suits.cutting.isSelf suits.cutting.status')
            .lean(),
        Order.find({
            orderStatus: { $ne: 'Cancelled' },
            $or: [{ orderStatus: 'Delivered' }, { 'deliveries.0': { $exists: true } }]
        })
            .select('orderStatus netAmount subtotal discountAmount deliveredAt receivedAtDelivery updatedAt createdAt deliveries.date deliveries.items')
            .lean(),
        Order.find({ orderStatus: { $nin: ['Delivered', 'Cancelled'] } })
            .select('netAmount totalAmount discountAmount paidAmount advancePaid deliveries.amount')
            .lean(),
        Customer.aggregate([
            { $group: { _id: null, total: { $sum: { $ifNull: ['$duesBalance', 0] } } } }
        ]),
        // Cash receiving (Advance + delivery + counter collections - active cash only)
        Payment.aggregate([
            { $match: { status: 'active', kind: { $in: ['receipt', 'refund'] }, ...inDates } },
            { $group: { _id: '$kind', total: { $sum: '$amount' } } }
        ]),
        WorkerLedger.aggregate([
            { $match: { type: { $in: ['suit', 'advance'] }, ...inDates } },
            { $group: { _id: { type: '$type', paid: { $eq: ['$status', 'Paid'] } }, total: { $sum: '$amount' } } }
        ]),
        WorkerLedger.aggregate([
            { $match: { status: 'Pending' } },
            {
                $group: {
                    _id: '$worker',
                    net: { $sum: { $cond: [{ $eq: ['$type', 'suit'] }, '$amount', { $multiply: ['$amount', -1] }] } }
                }
            },
            { $lookup: { from: Worker.collection.name, localField: '_id', foreignField: '_id', as: 'worker' } },
            { $match: { 'worker.0': { $exists: true } } }
        ]),
        // Direct Shop Expenses & Material Expenses (Exclude duplicate vendor settlement payments)
        Expense.aggregate([
            { $match: { title: { $not: /^Vendor Payment/i }, ...inDates } },
            { $group: { _id: null, total: { $sum: '$amount' } } }
        ]),
        Supplier.aggregate([
            {
                $group: {
                    _id: null,
                    payable: { $sum: '$balancePayable' },
                    purchases: { $sum: '$totalPurchases' },
                    paid: { $sum: '$totalPaid' }
                }
            }
        ]),
        start || end
            ? SupplierLedger.aggregate([
                { $match: inDates },
                { $group: { _id: '$type', total: { $sum: '$amount' } } }
            ])
            : []
    ]);
    const totalOf = (rows, id) => rows.find((r) => r._id === id)?.total || 0;

    let totalSuitsCount = 0;
    
    let ownerStitchedCount = 0;
    let ownerCuttingCount = 0;
    let workerStitchedCount = 0;
    let pendingInspectionCount = 0;
    let reworkCount = 0;

    orders.forEach(order => {
        if (order.suits && order.suits.length > 0) {
            order.suits.forEach(suit => {
                totalSuitsCount++;

                // Stitching analysis
                if (suit.stitching?.isSelf || (!suit.assignedWorker && !suit.stitching?.assignedWorker)) {
                    if (suit.stitchingStatus === 'Stitched') {
                        ownerStitchedCount++;
                    }
                } else {
                    if (suit.stitchingStatus === 'Stitched') {
                        workerStitchedCount++;
                    }
                }

                // Cutting analysis
                // lean() does not fill in the default (true) of orders older than this field
                if (suit.cutting?.isSelf ?? true) {
                    if (suit.cutting?.status === 'Completed' || suit.stitchingStatus === 'Stitched') {
                        ownerCuttingCount++;
                    }
                }

                if (suit.stitchingStatus === 'Submitted for Inspection') {
                    pendingInspectionCount++;
                } else if (suit.stitchingStatus === 'Rework Required') {
                    reworkCount++;
                }
            });
        }
    });

    // 1b. Realized Revenue: each suit counts on the day it was handed over — matches Customer Khata
    const inPeriod = (date) => {
        if (!start && !end) return true;
        const d = new Date(date);
        return !isNaN(d.getTime()) && !(start && d < start) && !(end && d > end);
    };
    let totalRevenue = 0;
    let deliveredOrdersCount = 0;
    handedOverOrders.map(toCoreOrder).forEach((order) => {
        const inRange = deliveriesOf(order).filter((d) => inPeriod(d.date));
        if (inRange.length === 0) return;
        deliveredOrdersCount++;
        inRange.forEach((d) => { totalRevenue += d.amount; });
    });

    // 1c. Live Customer Receivables (Delivered order dues + legacy opening dues = sum of Customer.duesBalance)
    const totalBalanceReceivable = Math.max(0, customerDuesAgg[0]?.total || 0);

    // 1d. Active / Undelivered Orders Pipeline (Informational only — excluded from Revenue & Receivable)
    let pipelineTotalValue = 0;
    let pipelineAdvancePaid = 0;
    let pipelineRemaining = 0;
    activePipelineOrders.forEach((order) => {
        const net = order.netAmount != null
            ? Number(order.netAmount)
            : (Number(order.totalAmount || 0) - Number(order.discountAmount || 0));
        const paid = order.paidAmount != null ? Number(order.paidAmount) : Number(order.advancePaid || 0);
        // Suits already handed over are in Revenue / Receivable, not here
        const handedOver = sumDelivered(order);
        const openValue = net - handedOver;
        const openPaid = Math.max(0, paid - handedOver);
        pipelineTotalValue += openValue;
        pipelineAdvancePaid += openPaid;
        pipelineRemaining += Math.max(0, openValue - openPaid);
    });

    const totalAdvanceReceived = Math.max(0, totalOf(cashByKind, 'receipt') - totalOf(cashByKind, 'refund'));

    // 2. Worker Ledgers Financials (Expenses)
    const ledgerTotal = (type, paid) => wagesByStatus
        .filter((r) => r._id.type === type && (paid === undefined || r._id.paid === paid))
        .reduce((sum, r) => sum + r.total, 0);
    const totalWorkerWagesPaid = ledgerTotal('suit', true);
    const totalWorkerWagesPending = ledgerTotal('suit', false);
    const totalWorkerWagesIncurred = totalWorkerWagesPaid + totalWorkerWagesPending;
    const totalAdvancesGiven = ledgerTotal('advance');

    // 2b. Live karigar payable (not limited to the period): unpaid wages minus pending advances,
    // worked out per karigar so one karigar's extra advance never hides what another is owed.
    let totalWorkerNetPayable = 0;
    let totalWorkerAdvanceOutstanding = 0;
    pendingByWorker.forEach(({ net }) => {
        if (net > 0) totalWorkerNetPayable += net;
        else totalWorkerAdvanceOutstanding -= net;
    });

    // 3. Direct Shop Expenses & Material Expenses
    const totalShopExpenses = shopExpenses[0]?.total || 0;

    // 4. Supplier Material Outstanding Debt (Abhi deny hain Material walon ko)
    const totalSupplierPayable = supplierTotals[0]?.payable || 0; // live, not limited to the period
    const totalSupplierPurchases = start || end ? totalOf(supplierLedgerByType, 'purchase') : supplierTotals[0]?.purchases || 0;
    const totalSupplierPaid = start || end ? totalOf(supplierLedgerByType, 'payment') : supplierTotals[0]?.paid || 0;

    // Total Kharcha = Worker Wages + Shop Expenses (Rent, Bills, Materials, etc.)
    const totalKharcha = totalWorkerWagesIncurred + totalShopExpenses;

    // Net Business Profit = Total Kaam (Sales) - Total Kharcha
    const netShopBusinessProfit = totalRevenue - totalKharcha;

    // Standard baseline rate for owner labor estimation (e.g. standard stitch wage 600, cutting 200)
    const estimatedOwnerStitchValue = ownerStitchedCount * 600;
    const estimatedOwnerCutValue = ownerCuttingCount * 200;
    const totalOwnerLaborEarnings = estimatedOwnerStitchValue + estimatedOwnerCutValue;

    res.status(200).json({
        totalRevenue: Math.round(totalRevenue), // Realized Sales (Delivered orders only)
        totalAdvanceReceived: Math.round(totalAdvanceReceived), // Total Receiving (Advance + Delivery + Settlements - Refunds)
        totalBalanceReceivable: Math.round(totalBalanceReceivable), // Abhi Lenay Hain (Customer.duesBalance total)
        totalSuitsCount,
        totalKharcha: Math.round(totalKharcha), // Total Kharcha (Worker wages + Shop Expenses)
        totalShopExpenses: Math.round(totalShopExpenses), // Shop General + Material Expenses
        counts: {
            ordersCount: deliveredOrdersCount,
            bookedOrdersCount: orders.length,
            deliveredOrdersCount,
            ownerStitchedCount,
            ownerCuttingCount,
            workerStitchedCount,
            pendingInspectionCount,
            reworkCount
        },
        ordersCount: deliveredOrdersCount,
        activePipeline: {
            ordersCount: activePipelineOrders.length,
            totalValue: Math.round(pipelineTotalValue),
            advancePaid: Math.round(pipelineAdvancePaid),
            remainingBalance: Math.round(pipelineRemaining)
        },
        workerExpenses: {
            totalWorkerWagesIncurred,
            totalWorkerWagesPaid,
            totalWorkerWagesPending, // Unpaid wages earned in this period (before advances)
            totalWorkerNetPayable, // Abhi Denay Hain (Workers), live, after advances
            totalWorkerAdvanceOutstanding, // Live advance not yet covered by wages
            totalAdvancesGiven
        },
        supplierExpenses: {
            totalSupplierPayable, // Abhi Denay Hain (Material Suppliers)
            totalSupplierPurchases,
            totalSupplierPaid
        },
        ownerLabor: {
            estimatedOwnerStitchValue,
            estimatedOwnerCutValue,
            totalOwnerLaborEarnings
        },
        netShopBusinessProfit: Math.round(netShopBusinessProfit), // Net Profit = Total Kaam - Total Kharcha
        filter: {
            startDate: startDate || null,
            endDate: endDate || null
        }
    });
});

// 9. GET WORKER LEDGER (Supports DB Pagination)
const getWorkerLedger = catchAsync(async (req, res) => {
    const workerId = req.params.id;
    const { page, limit } = req.query;

    // Auth check: Admin or the worker themselves
    if (req.user.role !== 'admin' && req.user._id.toString() !== workerId.toString()) {
        res.status(403);
        throw new Error('Not authorized to view this ledger');
    }

    if (page || limit) {
        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(limit, 10) || 10);
        const skip = (currentPage - 1) * pageSize;

        const totalRecords = await WorkerLedger.countDocuments({ worker: workerId });
        const totalPages = Math.ceil(totalRecords / pageSize) || 1;

        const ledger = await WorkerLedger.find({ worker: workerId })
            .sort({ date: -1, createdAt: -1 })
            .skip(skip)
            .limit(pageSize);

        return res.status(200).json({
            data: ledger,
            pagination: {
                totalRecords,
                currentPage,
                totalPages,
                pageSize
            }
        });
    }

    const ledger = await WorkerLedger.find({ worker: workerId }).sort({ date: -1, createdAt: -1 });
    res.status(200).json(ledger);
});

// 10. RECORD ADVANCE TRANSACTION
const addWorkerAdvance = catchAsync(async (req, res) => {
    const workerId = req.params.id;
    const { amount, operation, description, date } = req.body;

    if (amount === undefined || isNaN(amount) || Number(amount) < 0) {
        res.status(400);
        throw new Error('Please provide a valid positive amount');
    }

    const worker = await Worker.findById(workerId);
    if (!worker) {
        res.status(404);
        throw new Error('Worker not found');
    }

    const value = Number(amount);
    let ledgerAmount = value;
    let desc = description || 'Advance Taken';

    if (operation === 'add') {
        worker.advanceAmount += value;
        ledgerAmount = value;
    } else if (operation === 'subtract') {
        worker.advanceAmount = Math.max(0, worker.advanceAmount - value);
        ledgerAmount = -value;
        desc = description || 'Advance Deducted / Paid Back';
    } else if (operation === 'set') {
        const diff = value - worker.advanceAmount;
        worker.advanceAmount = value;
        ledgerAmount = diff;
        desc = description || `Advance Adjusted to Rs ${value}`;
    } else {
        res.status(400);
        throw new Error('Invalid operation type');
    }

    await worker.save();

    // Create ledger entry if it's not zero change
    let ledgerEntry = null;
    if (ledgerAmount !== 0) {
        ledgerEntry = await WorkerLedger.create({
            worker: workerId,
            type: 'advance',
            amount: ledgerAmount,
            description: desc,
            status: 'Pending',
            date: date ? new Date(date) : new Date()
        });
    }

    res.status(200).json({
        message: 'Advance recorded successfully',
        worker: {
            _id: worker._id,
            name: worker.name,
            advanceAmount: worker.advanceAmount
        },
        ledgerEntry
    });
});

// Pending entries a salary settles: suits earned inside the period, plus EVERY advance still
// pending up to its end. An older advance is still owed, so it must not be skipped.
const pendingSalaryFilter = (workerId, start, end) => ({
    worker: workerId,
    status: 'Pending',
    $or: [
        { type: 'suit', date: { $gte: start, $lte: end } },
        { type: 'advance', date: { $lte: end } }
    ]
});

// 11. CALCULATE WORKER SALARY (DRY RUN)
const calculateWorkerSalary = catchAsync(async (req, res) => {
    const workerId = req.params.id;
    const { startDate, endDate } = req.query;

    if (!startDate || !endDate) {
        res.status(400);
        throw new Error('Please provide both start date and end date');
    }

    const start = parseKarachiBoundary(startDate, false);
    const end = parseKarachiBoundary(endDate, true);
    if (!start || !end) {
        res.status(400);
        throw new Error('Please provide valid start date and end date');
    }

    const pendingEntries = await WorkerLedger.find(pendingSalaryFilter(workerId, start, end)).sort({ date: 1 });

    let totalEarned = 0;
    let totalAdvance = 0;

    const suits = [];
    const advances = [];

    pendingEntries.forEach(entry => {
        if (entry.type === 'suit') {
            totalEarned += entry.amount;
            suits.push(entry);
        } else if (entry.type === 'advance') {
            totalAdvance += entry.amount;
            advances.push(entry);
        }
    });

    const deductedAdvance = totalAdvance > 0
        ? Math.min(Math.max(0, totalEarned), totalAdvance)
        : totalAdvance;
    const carryForwardAdvance = totalAdvance > 0
        ? Math.max(0, totalAdvance - deductedAdvance)
        : 0;
    const netPaid = Math.max(0, totalEarned - deductedAdvance);

    res.status(200).json({
        workerId,
        startDate: start,
        endDate: end,
        totalEarned,
        totalAdvance,
        deductedAdvance,
        carryForwardAdvance,
        netPaid,
        suits,
        advances
    });
});

// 12. PAY WORKER SALARY (SETTLE LEDGER ENTRIES)
const payWorkerSalary = catchAsync(async (req, res) => {
    const workerId = req.params.id;
    const { startDate, endDate, notes } = req.body;

    if (!startDate || !endDate) {
        res.status(400);
        throw new Error('Please provide both start date and end date');
    }

    const start = parseKarachiBoundary(startDate, false);
    const end = parseKarachiBoundary(endDate, true);
    if (!start || !end) {
        res.status(400);
        throw new Error('Please provide valid start date and end date');
    }

    // One transaction: two simultaneous requests can never pay the same entries twice
    const result = await runInTransaction(async (session) => {
        const worker = await Worker.findById(workerId).session(session);
        if (!worker) {
            throw httpError(404, 'Worker not found');
        }

        const pendingEntries = await WorkerLedger.find(pendingSalaryFilter(workerId, start, end)).session(session);

        if (pendingEntries.length === 0) {
            throw httpError(400, 'No pending ledger entries found in this date range');
        }

        let totalEarned = 0;
        let totalAdvance = 0;

        pendingEntries.forEach(entry => {
            if (entry.type === 'suit') {
                totalEarned += entry.amount;
            } else if (entry.type === 'advance') {
                totalAdvance += entry.amount;
            }
        });

        if (totalEarned <= 0 && totalAdvance > 0) {
            throw httpError(400, 'No pending suit earnings found in this date range to deduct advance from');
        }

        const deductedAdvance = totalAdvance > 0
            ? Math.min(Math.max(0, totalEarned), totalAdvance)
            : totalAdvance;
        const carryForwardAdvance = totalAdvance > 0
            ? Math.max(0, totalAdvance - deductedAdvance)
            : 0;
        const netPaid = Math.max(0, totalEarned - deductedAdvance);

        const autoCarryNote = carryForwardAdvance > 0
            ? `Advance Rs ${deductedAdvance.toLocaleString()} deducted; Rs ${carryForwardAdvance.toLocaleString()} carried forward`
            : '';
        const finalNotes = [notes, autoCarryNote].filter(Boolean).join(' | ');

        // Create Payment history record (records actually deducted advance and non-negative netPaid)
        const [payment] = await WorkerPayment.create([{
            worker: workerId,
            startDate: start,
            endDate: end,
            totalEarned,
            totalAdvance: deductedAdvance,
            netPaid,
            notes: finalNotes
        }], { session });

        // Mark the entries Paid. If another request already paid any of them, undo everything.
        const settled = await WorkerLedger.updateMany(
            { _id: { $in: pendingEntries.map(e => e._id) }, status: 'Pending' },
            { status: 'Paid', paymentId: payment._id },
            { session }
        );
        if (settled.modifiedCount !== pendingEntries.length) {
            throw httpError(409, 'This salary was already settled by another request. Please refresh.');
        }

        // Carry forward unrecovered excess advance as a new Pending entry for the next period
        let carryForwardEntry = null;
        if (carryForwardAdvance > 0) {
            [carryForwardEntry] = await WorkerLedger.create([{
                worker: workerId,
                type: 'advance',
                amount: carryForwardAdvance,
                description: `Advance Carried Forward (unrecovered from ${start.toLocaleDateString()} - ${end.toLocaleDateString()})`,
                status: 'Pending',
                date: end
            }], { session });
        }

        // Deduct ONLY the recovered portion from worker's running advance balance
        worker.advanceAmount = Math.max(0, worker.advanceAmount - deductedAdvance);
        await worker.save({ session });

        return {
            message: carryForwardAdvance > 0
                ? `Salary settled. Rs ${carryForwardAdvance.toLocaleString()} advance carried forward.`
                : 'Salary payment processed successfully',
            payment,
            carryForwardAdvance,
            carryForwardEntry,
            worker: {
                _id: worker._id,
                name: worker.name,
                advanceAmount: worker.advanceAmount
            }
        };
    });

    res.status(201).json(result);
});

// 13. GET WORKER SALARY PAYMENT HISTORY (Supports DB Pagination)
const getWorkerPayments = catchAsync(async (req, res) => {
    const workerId = req.params.id;
    const { page, limit } = req.query;

    if (req.user.role !== 'admin' && req.user._id.toString() !== workerId.toString()) {
        res.status(403);
        throw new Error('Not authorized to view payment history');
    }

    if (page || limit) {
        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(limit, 10) || 10);
        const skip = (currentPage - 1) * pageSize;

        const totalRecords = await WorkerPayment.countDocuments({ worker: workerId });
        const totalPages = Math.ceil(totalRecords / pageSize) || 1;

        const payments = await WorkerPayment.find({ worker: workerId })
            .sort({ paymentDate: -1 })
            .skip(skip)
            .limit(pageSize);

        return res.status(200).json({
            data: payments,
            pagination: {
                totalRecords,
                currentPage,
                totalPages,
                pageSize
            }
        });
    }

    const payments = await WorkerPayment.find({ worker: workerId }).sort({ paymentDate: -1 });
    res.status(200).json(payments);
});

// 14. GET WORKER DETAILS FOR ADMIN
const getWorkerDetails = catchAsync(async (req, res) => {
    const workerId = req.params.id;
    const worker = await Worker.findById(workerId);
    
    if (!worker) {
        res.status(404);
        throw new Error('Worker not found');
    }

    // Find all orders that have suits assigned to this worker
    const orders = await Order.find({ 'suits.assignedWorker': workerId })
        .select('orderNumber bookingDate deliveryDate customer suits._id suits.assignedWorker suits.wearer suits.fabricDetails suits.volumeNo suits.price suits.stitchingStatus')
        .populate('customer', 'name')
        .populate('suits.wearer', 'name')
        .sort({ bookingDate: -1 })
        .lean();

    const assignedSuits = [];
    const stitchedSuits = [];

    orders.forEach(order => {
        order.suits.forEach(suit => {
            if (suit.assignedWorker && suit.assignedWorker.toString() === workerId.toString()) {
                const suitData = {
                    orderId: order._id,
                    orderNumber: order.orderNumber,
                    bookingDate: order.bookingDate,
                    deliveryDate: order.deliveryDate,
                    customerName: order.customer?.name || 'Unknown',
                    suitId: suit._id,
                    fabricDetails: suit.fabricDetails,
                    volumeNo: suit.volumeNo,
                    wearerName: suit.wearer?.name || order.customer?.name || 'Unknown',
                    price: suit.price,
                    stitchingStatus: suit.stitchingStatus
                };

                if (suit.stitchingStatus === 'Stitched') {
                    stitchedSuits.push(suitData);
                } else {
                    assignedSuits.push(suitData);
                }
            }
        });
    });

    res.status(200).json({
        worker,
        assignedSuits,
        stitchedSuits
    });
});

// 15. UPDATE LEDGER ENTRY (ADMIN ONLY)
const updateLedgerEntry = catchAsync(async (req, res) => {
    const { ledgerId } = req.params;
    const { amount, date, description } = req.body;

    const entry = await WorkerLedger.findById(ledgerId);
    if (!entry) {
        res.status(404);
        throw new Error('Ledger entry not found');
    }

    if (entry.status === 'Paid') {
        res.status(400);
        throw new Error('Cannot edit a paid ledger entry');
    }

    const worker = await Worker.findById(entry.worker);
    if (!worker) {
        res.status(404);
        throw new Error('Worker associated with ledger entry not found');
    }

    const oldAmount = entry.amount;
    const newAmount = Number(amount);

    if (isNaN(newAmount)) {
        res.status(400);
        throw new Error('Invalid amount');
    }

    // Update ledger entry
    entry.amount = newAmount;
    entry.date = date ? new Date(date) : entry.date;
    entry.description = description || entry.description;
    await entry.save();

    // If it's an advance, update worker's running advance total
    if (entry.type === 'advance') {
        worker.advanceAmount = Math.max(0, worker.advanceAmount - oldAmount + newAmount);
        await worker.save();
    }

    res.status(200).json({
        message: 'Ledger entry updated successfully',
        entry,
        workerAdvance: worker.advanceAmount
    });
});

// 16. DELETE LEDGER ENTRY (ADMIN ONLY)
const deleteLedgerEntry = catchAsync(async (req, res) => {
    const { ledgerId } = req.params;

    const entry = await WorkerLedger.findById(ledgerId);
    if (!entry) {
        res.status(404);
        throw new Error('Ledger entry not found');
    }

    if (entry.status === 'Paid') {
        res.status(400);
        throw new Error('Cannot delete a paid ledger entry');
    }

    const worker = await Worker.findById(entry.worker);
    if (worker && entry.type === 'advance') {
        worker.advanceAmount = Math.max(0, worker.advanceAmount - entry.amount);
        await worker.save();
    }

    // If it's a suit entry, reset its stitchingStatus in the Order back to 'Assigned'
    if (entry.type === 'suit' && entry.orderId && entry.suitId) {
        const order = await Order.findById(entry.orderId);
        if (order) {
            const suit = order.suits.id(entry.suitId);
            if (suit) {
                suit.stitchingStatus = 'Assigned';
                await order.save();
            }
        }
    }

    await entry.deleteOne();

    res.status(200).json({
        message: 'Ledger entry deleted successfully',
        ledgerId,
        workerAdvance: worker ? worker.advanceAmount : 0
    });
});

module.exports = {
    createWorker,
    getWorkers,
    getWorkerById,
    updateWorker,
    deleteWorker,
    getWorkerDashboard,
    submitSuitForInspection,
    adminApproveSuit,
    adminRejectSuit,
    adminAssignStage,
    getFinancialSummary,
    markSuitAsStitched,
    adminAssignWorker,
    getWorkerLedger,
    addWorkerAdvance,
    calculateWorkerSalary,
    payWorkerSalary,
    getWorkerPayments,
    getWorkerDetails,
    updateLedgerEntry,
    deleteLedgerEntry
};
