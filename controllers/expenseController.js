const Supplier = require('../models/Supplier');
const SupplierLedger = require('../models/SupplierLedger');
const Expense = require('../models/Expense');
const catchAsync = require('../middleware/asyncHandler');
const escapeRegex = require('../utils/escapeRegex');
const httpError = require('../utils/httpError');
const { runInTransaction } = require('../utils/withTransaction');
const { withIdempotency } = require('../services/accountingService');

// 1. Create Supplier
const createSupplier = catchAsync(async (req, res) => {
    const { name, shopName, phone, category, address } = req.body;

    if (!name || !shopName || !phone) {
        return res.status(400).json({
            success: false,
            message: 'Name, Shop Name and Phone number are required'
        });
    }

    const supplier = await Supplier.create({
        name,
        shopName,
        phone,
        category: category || 'General Accessories',
        address: address || ''
    });

    res.status(201).json({
        success: true,
        message: 'Supplier registered successfully',
        data: supplier
    });
});

// 2. Get All Suppliers (Supports DB Pagination & Search)
const getSuppliers = catchAsync(async (req, res) => {
    const { page, limit, search } = req.query;

    let query = {};
    if (search && search.trim()) {
        const regex = new RegExp(escapeRegex(search.trim()), 'i');
        query.$or = [
            { name: regex },
            { shopName: regex },
            { phone: regex },
            { category: regex }
        ];
    }

    // Aggregate summary across all suppliers
    const allSuppliers = await Supplier.find({});
    let totalPurchasesAll = 0;
    let totalPaidAll = 0;
    let totalBalancePayableAll = 0;

    allSuppliers.forEach(s => {
        totalPurchasesAll += (s.totalPurchases || 0);
        totalPaidAll += (s.totalPaid || 0);
        totalBalancePayableAll += (s.balancePayable || 0);
    });

    if (page || limit) {
        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(limit, 10) || 10);
        const skip = (currentPage - 1) * pageSize;

        const totalRecords = await Supplier.countDocuments(query);
        const totalPages = Math.ceil(totalRecords / pageSize) || 1;

        const suppliers = await Supplier.find(query)
            .sort({ createdAt: -1 })
            .skip(skip)
            .limit(pageSize);

        return res.status(200).json({
            success: true,
            summary: {
                totalPurchasesAll,
                totalPaidAll,
                totalBalancePayableAll,
                supplierCount: allSuppliers.length
            },
            data: suppliers,
            pagination: {
                totalRecords,
                currentPage,
                totalPages,
                pageSize
            }
        });
    }

    const suppliers = await Supplier.find(query).sort({ createdAt: -1 });

    res.status(200).json({
        success: true,
        summary: {
            totalPurchasesAll,
            totalPaidAll,
            totalBalancePayableAll,
            supplierCount: allSuppliers.length
        },
        data: suppliers
    });
});

// 3. Get Single Supplier & Ledger Statement (Supports DB Pagination)
const getSupplierLedger = catchAsync(async (req, res) => {
    const { id } = req.params;
    const { page, limit } = req.query;

    const supplier = await Supplier.findById(id);
    if (!supplier) {
        return res.status(404).json({
            success: false,
            message: 'Supplier not found'
        });
    }

    if (page || limit) {
        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(limit, 10) || 10);
        const skip = (currentPage - 1) * pageSize;

        const totalRecords = await SupplierLedger.countDocuments({ supplier: id });
        const totalPages = Math.ceil(totalRecords / pageSize) || 1;

        const ledger = await SupplierLedger.find({ supplier: id })
            .sort({ date: -1, createdAt: -1 })
            .skip(skip)
            .limit(pageSize);

        return res.status(200).json({
            success: true,
            supplier,
            ledger,
            pagination: {
                totalRecords,
                currentPage,
                totalPages,
                pageSize
            }
        });
    }

    const ledger = await SupplierLedger.find({ supplier: id }).sort({ date: -1, createdAt: -1 });

    res.status(200).json({
        success: true,
        supplier,
        ledger
    });
});

// 4. Add Purchase from Supplier (Maal Khareeda)
const addSupplierPurchase = catchAsync(async (req, res) => {
    const { id } = req.params;
    const { itemDetails, amount, paymentStatus, paymentMethod, notes, date } = req.body;

    const supplier = await Supplier.findById(id);
    if (!supplier) {
        return res.status(404).json({
            success: false,
            message: 'Supplier not found'
        });
    }

    const purchaseAmount = Number(amount);
    if (isNaN(purchaseAmount) || purchaseAmount <= 0) {
        return res.status(400).json({
            success: false,
            message: 'Valid purchase amount is required'
        });
    }

    const isPaidNow = paymentStatus === 'Paid';

    // 1. Create Supplier Ledger Entry
    const ledgerEntry = await SupplierLedger.create({
        supplier: id,
        date: date ? new Date(date) : new Date(),
        itemDetails: itemDetails || 'Material items purchase',
        type: 'purchase',
        amount: purchaseAmount,
        paidAmount: isPaidNow ? purchaseAmount : 0,
        paidAtPurchase: isPaidNow ? purchaseAmount : 0,
        paymentStatus: isPaidNow ? 'Paid' : 'Unpaid',
        paymentMethod: paymentMethod || (isPaidNow ? 'Cash' : 'Credit'),
        notes: notes || ''
    });

    // 2. Update Supplier balances
    supplier.totalPurchases += purchaseAmount;
    if (isPaidNow) {
        supplier.totalPaid += purchaseAmount;
    } else {
        supplier.balancePayable += purchaseAmount;
    }
    await supplier.save();

    // 3. Record in Shop Expenses Journal
    await Expense.create({
        title: `${supplier.shopName} - ${itemDetails}`,
        category: 'Material & Supplies',
        amount: purchaseAmount,
        date: date ? new Date(date) : new Date(),
        paidTo: supplier.shopName,
        paymentMethod: isPaidNow ? (paymentMethod || 'Cash') : 'Credit',
        supplierId: supplier._id,
        supplierLedgerId: ledgerEntry._id,
        notes: isPaidNow ? 'Paid immediately' : 'Purchased on Udhar / Credit'
    });

    res.status(201).json({
        success: true,
        message: 'Material purchase recorded successfully',
        data: {
            ledgerEntry,
            supplier
        }
    });
});

// 5. Settle / Pay Supplier (Supplier ko paise diye)
const settleSupplierPayment = catchAsync(async (req, res) => {
    const { id } = req.params;
    const { amount, paymentMethod, notes, date, idempotencyKey } = req.body;

    const payAmount = Number(amount);
    if (isNaN(payAmount) || payAmount <= 0) {
        return res.status(400).json({
            success: false,
            message: 'Valid payment amount is required'
        });
    }

    // One transaction + idempotency key: a double click can never pay the supplier twice
    const result = await runInTransaction((session) =>
        withIdempotency(idempotencyKey, `supplier:pay:${id}`, async () => {
            const supplier = await Supplier.findById(id).session(session);
            if (!supplier) {
                throw httpError(404, 'Supplier not found');
            }

            const currentPayable = Number(supplier.balancePayable) || 0;
            if (currentPayable <= 0) {
                throw httpError(400, `No payable balance remaining for ${supplier.shopName}`);
            }
            if (payAmount > currentPayable) {
                throw httpError(400, `Payment amount (Rs ${payAmount.toLocaleString()}) cannot exceed payable balance (Rs ${currentPayable.toLocaleString()})`);
            }

            // 1. Create Payment Ledger Entry
            const paymentDate = date ? new Date(date) : new Date();
            const [paymentEntry] = await SupplierLedger.create([{
                supplier: id,
                date: paymentDate,
                itemDetails: `Payment settlement to ${supplier.shopName}`,
                type: 'payment',
                amount: payAmount,
                paymentStatus: 'Paid',
                paymentMethod: paymentMethod || 'Cash',
                notes: notes || 'Supplier Khata balance settlement'
            }], { session });

            // 2. Mark previous unpaid/partial purchases as Paid/Settled (FIFO using remaining due)
            let remainingToSettle = payAmount;
            const unpaidPurchases = await SupplierLedger.find({
                supplier: id,
                type: 'purchase',
                paymentStatus: { $in: ['Unpaid', 'Partial'] }
            }).sort({ date: 1, createdAt: 1 }).session(session);

            for (const purchase of unpaidPurchases) {
                if (remainingToSettle <= 0) break;
                const alreadyPaid = Number(purchase.paidAmount) || 0;
                const dueOnPurchase = Math.max(0, purchase.amount - alreadyPaid);

                if (dueOnPurchase <= 0) {
                    purchase.paidAmount = purchase.amount;
                    purchase.paymentStatus = 'Paid';
                    await purchase.save({ session });
                    continue;
                }

                if (remainingToSettle >= dueOnPurchase) {
                    purchase.paidAmount = purchase.amount;
                    purchase.paymentStatus = 'Paid';
                    remainingToSettle -= dueOnPurchase;
                    await purchase.save({ session });
                } else {
                    purchase.paidAmount = alreadyPaid + remainingToSettle;
                    purchase.paymentStatus = 'Partial';
                    remainingToSettle = 0;
                    await purchase.save({ session });
                }
            }

            // 3. Update Supplier overall balances
            supplier.totalPaid += payAmount;
            supplier.balancePayable = Math.max(0, currentPayable - payAmount);
            await supplier.save({ session });

            // If total payable is now 0, mark any leftover legacy Partial/Unpaid entries as Paid
            if (supplier.balancePayable === 0) {
                const leftoverPurchases = await SupplierLedger.find({
                    supplier: id,
                    type: 'purchase',
                    paymentStatus: { $in: ['Unpaid', 'Partial'] }
                }).session(session);
                for (const lp of leftoverPurchases) {
                    lp.paidAmount = lp.amount;
                    lp.paymentStatus = 'Paid';
                    await lp.save({ session });
                }
            }

            return {
                success: true,
                message: `Rs ${payAmount} paid to ${supplier.shopName} successfully`,
                data: {
                    paymentEntry,
                    supplier
                }
            };
        }, session)
    );

    res.status(200).json(result);
});

// 6. Delete Supplier
const deleteSupplier = catchAsync(async (req, res) => {
    const { id } = req.params;

    const supplier = await Supplier.findById(id);
    if (!supplier) {
        return res.status(404).json({
            success: false,
            message: 'Supplier not found'
        });
    }

    if ((Number(supplier.balancePayable) || 0) > 0) {
        return res.status(400).json({
            success: false,
            message: `Cannot delete ${supplier.shopName}: Rs ${supplier.balancePayable.toLocaleString()} payable balance is still pending.`
        });
    }

    await SupplierLedger.deleteMany({ supplier: id });
    await Supplier.findByIdAndDelete(id);

    res.status(200).json({
        success: true,
        message: 'Supplier and related ledger removed successfully'
    });
});

// 7. Create Direct Shop Expense (Rent, Electricity, Tea, Maintenance)
const createDirectExpense = catchAsync(async (req, res) => {
    const { title, category, amount, date, paidTo, paymentMethod, notes } = req.body;

    const expAmount = Number(amount);
    if (!title || isNaN(expAmount) || expAmount <= 0) {
        return res.status(400).json({
            success: false,
            message: 'Valid title and amount are required'
        });
    }

    const expense = await Expense.create({
        title,
        category: category || 'Misc & General',
        amount: expAmount,
        date: date ? new Date(date) : new Date(),
        paidTo: paidTo || '',
        paymentMethod: paymentMethod || 'Cash',
        notes: notes || ''
    });

    res.status(201).json({
        success: true,
        message: 'Shop expense logged successfully',
        data: expense
    });
});

// 8. Get All Shop Expenses (Supports DB Pagination & Search)
const getExpenses = catchAsync(async (req, res) => {
    const { category, startDate, endDate, page, limit, search } = req.query;

    let query = {};
    if (category && category !== 'All') {
        query.category = category;
    }

    if (search && search.trim()) {
        const regex = new RegExp(escapeRegex(search.trim()), 'i');
        query.$or = [
            { title: regex },
            { paidTo: regex },
            { notes: regex }
        ];
    }

    if (startDate || endDate) {
        query.date = {};
        if (startDate) query.date.$gte = new Date(startDate);
        if (endDate) query.date.$lte = new Date(endDate);
    }

    // Category totals calculation across matching filters
    const allMatchingExpenses = await Expense.find(query);
    let totalExpenseAmount = 0;
    const categoryTotals = {};

    allMatchingExpenses.forEach(e => {
        totalExpenseAmount += (e.amount || 0);
        categoryTotals[e.category] = (categoryTotals[e.category] || 0) + (e.amount || 0);
    });

    if (page || limit) {
        const currentPage = Math.max(1, parseInt(page, 10) || 1);
        const pageSize = Math.max(1, parseInt(limit, 10) || 10);
        const skip = (currentPage - 1) * pageSize;

        const totalRecords = await Expense.countDocuments(query);
        const totalPages = Math.ceil(totalRecords / pageSize) || 1;

        const expenses = await Expense.find(query)
            .sort({ date: -1, createdAt: -1 })
            .skip(skip)
            .limit(pageSize);

        return res.status(200).json({
            success: true,
            totalExpenseAmount,
            categoryTotals,
            count: totalRecords,
            data: expenses,
            pagination: {
                totalRecords,
                currentPage,
                totalPages,
                pageSize
            }
        });
    }

    const expenses = await Expense.find(query).sort({ date: -1, createdAt: -1 });

    res.status(200).json({
        success: true,
        totalExpenseAmount,
        categoryTotals,
        count: expenses.length,
        data: expenses
    });
});

// 9. Delete Direct Expense (and reverse linked supplier purchase if applicable)
const deleteExpense = catchAsync(async (req, res) => {
    const { id } = req.params;

    const expense = await Expense.findById(id);
    if (!expense) {
        return res.status(404).json({
            success: false,
            message: 'Expense not found'
        });
    }

    if (expense.supplierId) {
        const supplier = await Supplier.findById(expense.supplierId);
        let ledgerEntry = expense.supplierLedgerId
            ? await SupplierLedger.findById(expense.supplierLedgerId)
            : null;

        // Legacy fallback when supplierLedgerId wasn't stored on Expense
        if (!ledgerEntry && supplier) {
            const expectedPrefix = `${supplier.shopName} - `;
            const parsedItem = expense.title?.startsWith(expectedPrefix)
                ? expense.title.slice(expectedPrefix.length)
                : null;
            const fallbackQuery = {
                supplier: expense.supplierId,
                type: 'purchase',
                amount: expense.amount
            };
            if (parsedItem) fallbackQuery.itemDetails = parsedItem;
            ledgerEntry = await SupplierLedger.findOne(fallbackQuery).sort({ createdAt: -1 });
        }

        if (ledgerEntry) {
            const isCreditPurchase = expense.paymentMethod === 'Credit';
            const hasSettlementPayments =
                isCreditPurchase &&
                (ledgerEntry.paymentStatus === 'Paid' ||
                    ledgerEntry.paymentStatus === 'Partial' ||
                    (Number(ledgerEntry.paidAmount) || 0) > 0);

            if (hasSettlementPayments) {
                return res.status(400).json({
                    success: false,
                    message: 'Cannot delete this supplier purchase expense because settlement payments have already been applied to it.'
                });
            }

            if (supplier) {
                supplier.totalPurchases = Math.max(0, (supplier.totalPurchases || 0) - ledgerEntry.amount);
                if (ledgerEntry.paymentStatus === 'Paid') {
                    supplier.totalPaid = Math.max(0, (supplier.totalPaid || 0) - ledgerEntry.amount);
                } else {
                    supplier.balancePayable = Math.max(0, (supplier.balancePayable || 0) - ledgerEntry.amount);
                }
                await supplier.save();
            }

            await ledgerEntry.deleteOne();
        }
    }

    await Expense.findByIdAndDelete(id);

    res.status(200).json({
        success: true,
        message: 'Expense entry deleted successfully'
    });
});

module.exports = {
    createSupplier,
    getSuppliers,
    getSupplierLedger,
    addSupplierPurchase,
    settleSupplierPayment,
    deleteSupplier,
    createDirectExpense,
    getExpenses,
    deleteExpense
};
